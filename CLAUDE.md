# Marginalia

Personal AI reading companion (see SPEC.md). Single user, local-first, zero paid APIs.

- Backend: `backend/app` (FastAPI). `ingest.py` = PDF → blocks/chapters/figures (PyMuPDF + OnnxTR word-level OCR, raw OCR cached in `ocr_cache.json` so re-processing takes seconds),
  `epub.py` = EPUB → same blocks/chapters/figures (no OCR; chapters from the EPUB's nav/NCX, print page numbers from
  pagebreak markers else ~300-word pages, noterefs → raised digits, own cover; DRM-locked EPUBs are refused; no 'Original' page view),
  `cleanup.py` = post-OCR fixes (look-alike words, book-vocabulary spelling, glued words, footnote superscripts, drop caps),
  `knowledge.py` = Phase 2: FTS5 search (`blocks_fts`), Ask-the-book with page citations, recaps, people/timeline/glossary
  (from enrichment.json, else AI-built into `knowledge` table),
  `identify.py` = real title/author from the first pages (AI) + cover from Open Library / Google Books (optional
  GOOGLE_BOOKS_API_KEY); runs once after first processing; user-edited titles (title_source='user') are never overwritten,
  `cleanup.FootnoteSequencer` = raises footnote numbers only when they follow the book's 1,2,3… order,
  `study.py` = Phase 3: vocabulary (SM-2 reviews), highlights & notes (+ Markdown export), cross-book links, library search,
  `ai.py` = Gemini free tier first (falls back across GEMINI_FALLBACK_MODELS when busy), Ollama fallback, cached in SQLite `ai_cache`. `main.py` = API under `/api`
  and serves `frontend/dist` at `/`.
- Frontend: `frontend/src` (React + Vite + TS). `Reader.tsx` (tap word / select text / position),
  `Lookup.tsx` (word + explain cards; word card shows the offline WordNet dictionary from `dictionary.ts` — shards in
  `data/dictionary/` built by `tools/build_dictionary.py`, served at `/api/dict/<xx>`, downloadable in Settings), `Panels.tsx` (contents, summary, figures, settings, page view),
  `Explore.tsx` (recap, people, timeline, terms tabs + Ask/search panel). Reader has paged (CSS columns + transform), two-page and scroll layouts, highlights, read aloud (`speech.ts`),
  page-turn animation (`pageturn.ts`: clones the column row into 3-D leaf layers; setting `pageTurn` curl/slide/none; motion CSS at the end of `styles.css`, honours prefers-reduced-motion).
  `Vocab.tsx` (#/vocab flashcards), `MapView.tsx` (Leaflet + OSM), `offline.ts` + `public/sw.js` (offline downloads;
  needs HTTPS or localhost — see PHONE.md). Deep link: `#/book/<id>/at/<chapter>/<seq>`.
- Data: `data/marginalia.db`, `data/books/<id>/` (source.pdf or source.epub (`books.format`), cover.jpg, figures/, pages/, enrichment.json).
- Server-less site (the chosen way to host, see SITE.md): `npm run build:site` (vite `--mode site`, `LOCAL` in `mode.ts`) → `frontend/dist-site`.
  `tools/make_book_file.py` packs a processed book into `book-files/<title>.marginalia` (zip; never publish these);
  `tools/publish_books.py` uploads them + `library.json` + small covers to the user's PRIVATE GitHub repo (`book-files/` is its own git repo; refuses public ones);
  `local/gemini.ts` (key in localStorage, model fallback, answers kept in IndexedDB `ai`) + `prompts.ts` (must stay word-for-word like `ai.py`/`knowledge.py`) + `study.ts` (people/timeline build) + `AiSetup.tsx` = AI on the site;
  `local/github.ts` + `Shelf.tsx` = list/download/update from that repo with a read-only key kept in localStorage.
  Vercel: `vercel.json` (build + security headers; a new outside address must be added to its Content-Security-Policy; `preview:site` sends the same headers).
  The app repo is public: `.gitignore` keeps all of `data/` out except `data/dictionary/`; commit with the GitHub noreply email.
  `src/local/` = `zip.ts`, `store.ts` (IndexedDB), `search.ts` (FTS5-like search), `api.ts` (`localApi`, same shape as the server `api`:
  a new endpoint in `api.ts` needs a version there too). Show covers/figures/pages with `<BookImg>`, never a bare `<img>`.
- Android app (ANDROID.md): `android/` = Trusted Web Activity showing the live site in Chrome; no app code of its own. `tools/build_android.ps1` → `Marginalia.apk`.
  Signing key in `android/signing/` (git-ignored, never publish); its fingerprint is in `frontend/public/.well-known/assetlinks.json`, which must stay live or the app shows an address bar.
- Server copy (not in use): DEPLOY.md (Oracle Always Free). `deploy/deploy.ps1` (first|update|backup) uploads and runs `deploy/setup.sh`
  (venv, systemd `marginalia`, Caddy HTTPS on <ip>.sslip.io). `auth.py` = password login, only when MARGINALIA_PASSWORD is set.
- Python: always use `backend\.venv\Scripts\python`. Build frontend: `cd frontend; npm run build`.
- Test PDF: `backend\.venv\Scripts\python tools\make_sample_pdf.py <out.pdf>`; test EPUB: `tools\make_sample_epub.py <out.epub> [--epub2]`.

## "Enrich book X"
When the user asks to enrich/summarise a book, follow ENRICH.md exactly: export with `tools/export_book.py`,
read chapters, write `data/books/<id>/enrichment.json`. Do not call any paid API for this.
