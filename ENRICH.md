# Enriching a book with Claude Code (uses your Claude Pro plan, no API cost)

Marginalia can make chapter summaries itself with Gemini or the local model, but the best quality comes from
Claude. Open Claude Code in this folder and say:

> **enrich the book "<title>"**

Claude Code follows the steps below. You can also run them yourself.

## Steps (for Claude Code)

1. List books / export the chosen one as Markdown:
   ```
   backend\.venv\Scripts\python tools\export_book.py
   backend\.venv\Scripts\python tools\export_book.py "<id or part of title>"
   ```
   This writes `data/books/<id>/export/index.md` plus one file per chapter (`00.md`, `01.md`, …).
   `<!-- page N -->` comments show the original page numbers.
2. Read `index.md`, then read the chapters one at a time (long books may take more than one session —
   keep already-written chapters and continue where the file stops).
3. Write `data/books/<id>/enrichment.json` in this shape (UTF-8, keys of `chapters` are chapter idx as strings):

```json
{
  "version": 1,
  "source": "claude",
  "book_title": "…",
  "chapters": {
    "0": {
      "title": "Chapter title (for checking)",
      "short": "2–3 sentence overview.",
      "key_points": ["One sentence each: main ideas, arguments, events, discoveries, dates."],
      "detailed": "3–6 short paragraphs in Markdown.",
      "people": ["Important people in this chapter"],
      "terms": ["term: short definition"]
    }
  }
}
```

4. Phase 2 sections (same file, top level) power the Explore panel's People, Timeline and Terms tabs:

```json
{
  "people":   [{"name": "Full Name", "description": "who they are / their role", "chapters": [5, 7]}],
  "timeline": [{"date": "19 January 1990", "year": 1990, "event": "what happened", "chapter": 6,
                "anchor": "exact phrase or number from the text near the event",
                "note": "optional, e.g. 'date from general knowledge; the book does not give it'"}],
  "glossary": [{"term": "Waqf", "definition": "plain-English definition", "chapter": 7}],
  "places":   [{"name": "Ayodhya", "description": "why it matters", "lat": 26.7956, "lon": 82.1943, "chapters": [12]}]
}
```
The app finds pages itself (people/terms via search, events via `anchor` inside `chapter`).
`year` must be a number (negative for BCE). Only add dates the book does not give when clearly marked in `note`.

Guidelines: write for a curious general reader; for history keep dates, places and cause→effect; for
science explain concepts plainly; for fiction never mention events from later chapters inside an earlier
chapter's summary. Skip chapters that are only front matter / index (omit them from `chapters`).

The reader picks the file up immediately (no restart needed); summaries from Claude show
“Claude” as their source. Later phases will add `people`, `timeline` and `glossary` sections to this file.
