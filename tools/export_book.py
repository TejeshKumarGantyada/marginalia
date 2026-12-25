"""Export a processed book as Markdown chapter files, for enrichment by Claude Code.

Usage:
  backend\\.venv\\Scripts\\python tools\\export_book.py            # list books
  backend\\.venv\\Scripts\\python tools\\export_book.py <id or part of title>

Writes data/books/<id>/export/index.md and one file per chapter (NN.md).
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app import db  # noqa: E402
from app.config import BOOKS  # noqa: E402


def main():
    db.init()
    with db.db() as con:
        books = con.execute("SELECT id, title, author, page_count, status FROM books ORDER BY created_at").fetchall()
        if len(sys.argv) < 2:
            for b in books:
                print(f"{b['id']}  [{b['status']}]  {b['title']}  ({b['page_count']} pages)")
            return
        q = " ".join(sys.argv[1:]).lower()
        matches = [b for b in books if b["id"] == q or q in b["title"].lower()]
        if len(matches) != 1:
            print("No unique match. Books:" if not matches else "Several matches:")
            for b in matches or books:
                print(f"  {b['id']}  {b['title']}")
            sys.exit(1)
        book = matches[0]
        chapters = con.execute("SELECT * FROM chapters WHERE book_id=? ORDER BY idx", (book["id"],)).fetchall()
        out = BOOKS / book["id"] / "export"
        out.mkdir(parents=True, exist_ok=True)
        index = [f"# {book['title']}", f"Author: {book['author'] or 'unknown'}", f"Book id: {book['id']}", "",
                 "| idx | title | pages | words | file |", "|---|---|---|---|---|"]
        for ch in chapters:
            rows = con.execute("SELECT kind, page, text FROM blocks WHERE book_id=? AND chapter_idx=? ORDER BY seq",
                               (book["id"], ch["idx"])).fetchall()
            lines = [f"# [{ch['idx']}] {ch['title']}", f"(pages {ch['start_page']}–{ch['end_page']})", ""]
            last_page = None
            for r in rows:
                if r["page"] != last_page:
                    lines.append(f"<!-- page {r['page']} -->")
                    last_page = r["page"]
                if r["kind"] == "h":
                    lines.append(f"## {r['text']}")
                elif r["kind"] == "page":
                    lines.append("[Original page image — list page, OCR text not shown]")
                elif r["kind"] == "fig":
                    lines.append(f"[Figure: {r['text'] or 'no caption'}]")
                else:
                    lines.append(r["text"])
                lines.append("")
            name = f"{ch['idx']:02d}.md"
            (out / name).write_text("\n".join(lines), encoding="utf-8")
            index.append(f"| {ch['idx']} | {ch['title']} | {ch['start_page']}–{ch['end_page']} | {ch['words']} | {name} |")
        (out / "index.md").write_text("\n".join(index) + "\n", encoding="utf-8")
        enr = BOOKS / book["id"] / "enrichment.json"
        print(json.dumps({"book_id": book["id"], "title": book["title"], "chapters": len(chapters),
                          "export_dir": str(out), "enrichment_file": str(enr),
                          "already_enriched": enr.exists()}, indent=2))


if __name__ == "__main__":
    main()
