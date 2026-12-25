# Marginalia — Spec

A personal, private reading companion. Upload your own book PDFs (text or scanned) and read them
as clean digital books with context-aware help: meanings, simplification, translation, summaries,
figures, and (later) people, timelines and Q&A.

## Constraints
- Single user. Runs on the user's PC; phone connects over home Wi-Fi (or Tailscale) as a web app.
- Mostly non-fiction (history, science), some fiction. Books are in English.
- **No paid APIs.**
  - Live AI (word meaning, simplify, explain, translate): **Gemini API free tier** (key from aistudio.google.com).
  - Fallback when Gemini is unavailable / rate limited: **local Ollama** (`llama3.2` installed).
  - One-time, high-quality enrichment (summaries, key concepts, later people/timeline/glossary):
    **Claude Code on the user's Claude Pro plan**, written to a JSON file per book (see `ENRICH.md`).
  - Every AI answer is cached in SQLite, so repeat lookups cost nothing.
- Hardware: Ryzen 7 4800H, 16 GB RAM, GTX 1650 (4 GB). Local models limited to ~3–4B.

## Architecture
| Layer | Choice |
|---|---|
| Backend | Python 3.12, FastAPI, PyMuPDF (text, images, page renders), OnnxTR word-level OCR (scanned pages and phone photos of pages, CPU), SQLite |
| Frontend | React + TypeScript (Vite), responsive, installable on phone (web manifest) |
| Storage | `data/marginalia.db` + `data/books/<id>/` (source PDF, page renders, images, enrichment) |
| Serving | One process: FastAPI serves the API at `/api` and the built frontend at `/` on port 8000 |

## Ingestion pipeline (per uploaded PDF)
1. Save PDF, read metadata (title/author), render cover.
2. Per page: use the text layer if it exists; otherwise OCR the rendered page.
3. Clean: remove repeating headers/footers and page numbers, fix hyphenated line breaks, rebuild paragraphs,
   join paragraphs split across pages, detect headings by font size.
4. Chapters: PDF bookmarks → heading detection ("Chapter …", large fonts) → fallback fixed-size page ranges.
5. Images: extract embedded figures (skip tiny/decorative/duplicate images and full-page scan images),
   guess captions ("Fig.", "Plate", "Map", …), place them inline in the text at their position.
6. Every paragraph and figure remembers its original page number.

## MVP features (v0.1)
- **Library**: upload (drag & drop), processing progress, book cards with covers, delete.
- **Reader**
  - Clean text view (chapter by chapter) and original page view; switch any time; page markers in the margin.
  - Table of contents; reading position saved and restored; font size and light/dark/sepia themes.
  - **Tap a word** → meaning *in this sentence* (plus general meaning, part of speech, a note for names/terms).
  - **Select text** → Simplify / Explain / Translate (Hindi, Telugu, Tamil, Kannada, Malayalam, Bengali,
    Marathi, Gujarati, Odia, Punjabi, Urdu, …).
  - **Figures gallery** → every figure with caption and page; tap to jump there.
  - **Chapter summary panel** → shows Claude-enriched summary if present; otherwise "Generate" with Gemini/Ollama.
- **Status**: shows which AI provider answered (local-model answers are labelled as less reliable).

## Phase 2 (built)
- Explore panel: Recap, Summary, People (with page mentions), Timeline (by date / as told), Terms, Figures.
- Ask the book (answers cite pages, click to jump) and word/phrase search (SQLite FTS5, offline).
- "Welcome back" recap after 6+ hours away, with optional AI "Previously…".
- Spoiler-safe "Only what I've read" filter for people, timeline, terms, Ask and search.
- Printed page numbers, digital contents, one-page / two-page / scroll reading.

## Phase 3 (built)
- Vocabulary notebook: every looked-up word saved with its sentence; flashcard reviews with spaced repetition (#/vocab).
- Highlights in 4 colours with notes; Notes tab; export to Markdown.
- Read aloud with the browser's voices, sentence highlighting, auto page-turn and next chapter.
- Places on a map (Leaflet + OpenStreetMap), linked to pages.
- Links across books ("Also in") for people, terms and places; search across the whole library.
- Offline reading: download a book (service worker). Needs HTTPS (Tailscale) or localhost — see PHONE.md.

## Later phases
- Phase 2 (original plan, now built): "Where was I?" recap, key concepts, glossary, people index, timeline (real dates for
  history; story vs chronological order for fiction), Ask-the-book with page citations, spoiler-safe mode.
- Phase 3 (extras): vocabulary notebook + flashcards, highlights & notes export, read aloud, cross-book links,
  places on a map, chapter quizzes, reading stats, offline reading on phone.

## Known MVP limitations
- Vector-drawn diagrams (not embedded images) are not extracted as figures yet.
- Figures inside fully scanned pages are not cropped out yet (the whole page is visible in page view).
- Chapter detection can be wrong for unusual layouts; chapter editing comes in a later version.
