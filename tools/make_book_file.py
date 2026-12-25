"""Turn processed books into single .marginalia files for the server-less site (see SITE.md).

    backend\\.venv\\Scripts\\python tools\\make_book_file.py --all
    backend\\.venv\\Scripts\\python tools\\make_book_file.py <book id or part of the title> [--out folder]

A .marginalia file is a zip:
    book.json            title, chapters, text blocks, figures, summaries, people/timeline/glossary/places
    cover.jpg           cover, at most 700 px wide
    figures/<id>.jpg    pictures in the text
    pages/<n>.jpg       scans of list pages (contents, index) that the reader shows as images
The original PDF/EPUB is not included. The library is only read, never changed.
"""
import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

import pymupdf  # noqa: E402

from app import db, knowledge  # noqa: E402
from app.config import BOOKS  # noqa: E402

FORMAT_VERSION = 1
PICTURES = 1  # raise when the way pictures are packed changes, so every file is made again
GITHUB_LIMIT = 100 * 1024 * 1024


def jpeg(data: bytes, max_w: int, quality: int) -> bytes:
    """Shrink a picture to at most max_w wide, on white where it is transparent."""
    pix = pymupdf.Pixmap(data)
    w, h = pix.width, pix.height
    if not pix.alpha and w <= max_w and pix.colorspace and pix.colorspace.n <= 3:
        return pix.tobytes("jpeg", jpg_quality=quality)
    scale = min(1, max_w / w)
    with pymupdf.open() as doc:
        page = doc.new_page(width=max(1, round(w * scale)), height=max(1, round(h * scale)))
        page.insert_image(page.rect, stream=data, keep_proportion=False)
        return page.get_pixmap(alpha=False).tobytes("jpeg", jpg_quality=quality)


def page_scan(book_id: str, page: int) -> bytes:
    folder = BOOKS / book_id
    cached = folder / "pages" / f"{page}_1000.jpg"
    if cached.exists():
        return cached.read_bytes()
    if (folder / "source.pdf").exists():
        with pymupdf.open(folder / "source.pdf") as doc:
            p = doc[page - 1]
            z = 1000 / p.rect.width
            return p.get_pixmap(matrix=pymupdf.Matrix(z, z)).tobytes("jpeg", jpg_quality=78)
    from app import ingest
    return ingest.render_page(book_id, page, 1000).read_bytes()


def collect(con, b) -> dict:
    bid = b["id"]
    rows = lambda sql: [dict(r) for r in con.execute(sql, (bid,))]  # noqa: E731
    summaries = {}
    for r in con.execute("SELECT chapter_idx, provider, data FROM summaries WHERE book_id=?", (bid,)):
        summaries[str(r["chapter_idx"])] = {"summary": json.loads(r["data"]), "provider": r["provider"]}
    for k, v in knowledge.enrichment(bid).get("chapters", {}).items():
        summaries[k] = {"summary": v, "provider": "claude"}
    know = knowledge.knowledge(bid)
    return {
        "format": "marginalia-book",
        "version": FORMAT_VERSION,
        "book": {"id": bid, "title": b["title"], "author": b["author"] or "", "page_count": b["page_count"],
                 "format": b["format"], "page_labels": json.loads(b["page_labels"] or "[]")},
        "chapters": rows("SELECT idx, title, start_seq, end_seq, start_page, end_page, words FROM chapters "
                         "WHERE book_id=? ORDER BY idx"),
        "figures": rows("SELECT id, page, seq, chapter_idx, caption, width, height FROM figures "
                        "WHERE book_id=? ORDER BY id"),
        "blocks": rows("SELECT b.seq, b.chapter_idx, b.page, b.kind, b.level, b.text, b.figure_id, f.width, f.height "
                       "FROM blocks b LEFT JOIN figures f ON f.book_id=b.book_id AND f.id=b.figure_id "
                       "WHERE b.book_id=? ORDER BY b.seq"),
        "summaries": summaries,
        "knowledge": {"data": know["data"], "provider": know["provider"]},
        # where you are on the PC: used only the first time the book is added to a device
        "progress": {"pos_chapter": b["pos_chapter"], "pos_seq": b["pos_seq"], "pos_page": b["pos_page"],
                     "pos_updated_at": b["pos_updated_at"], "finished": b["finished"] or 0,
                     "read_marks": {str(r["idx"]): bool(r["read"]) for r in
                                    con.execute("SELECT idx, read FROM chapter_reads WHERE book_id=?", (bid,))}},
    }


def fingerprint(data: dict, folder: Path, file_hash: str) -> str:
    """Changes when the book's content does; your reading progress doesn't count."""
    h = hashlib.sha256(f"{PICTURES} {file_hash}".encode())
    h.update(json.dumps({k: v for k, v in data.items() if k != "progress"}, ensure_ascii=False, sort_keys=True).encode())
    for f in [folder / "cover.jpg"] + [folder / "figures" / f"{x['id']}.png" for x in data["figures"]]:
        h.update(f.read_bytes() if f.exists() else b"-")
    return h.hexdigest()[:16]


def read_book(path: Path) -> dict | None:
    """book.json of a .marginalia file, or None when it can't be read."""
    try:
        with zipfile.ZipFile(path) as z:
            return json.loads(z.read("book.json"))
    except (OSError, KeyError, ValueError, zipfile.BadZipFile):
        return None


def make(con, b, out_dir: Path) -> Path:
    folder = BOOKS / b["id"]
    data = collect(con, b)
    data["hash"] = fingerprint(data, folder, b["file_hash"] or "")
    name = re.sub(r"\s+", " ", re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", b["title"])).strip(" .")[:80].strip(" .")
    out = out_dir / f"{name or b['id']}.marginalia"
    old = read_book(out) if out.exists() else None
    if old and old["book"]["id"] != b["id"]:  # two books with the same title
        out = out_dir / f"{name} ({b['id']}).marginalia"
        old = read_book(out) if out.exists() else None
    if old and old.get("hash") == data["hash"]:
        print(f"  unchanged  {out.name}")
        return out
    tmp = out.with_suffix(".part")
    missing = []
    with zipfile.ZipFile(tmp, "w") as z:
        z.writestr("book.json", json.dumps(data, ensure_ascii=False, separators=(",", ":")),
                   zipfile.ZIP_DEFLATED, 9)
        if (folder / "cover.jpg").exists():
            z.writestr("cover.jpg", jpeg((folder / "cover.jpg").read_bytes(), 700, 85))
        for f in data["figures"]:
            src = folder / "figures" / f"{f['id']}.png"
            if src.exists():
                z.writestr(f"figures/{f['id']}.jpg", jpeg(src.read_bytes(), 1600, 82))
            else:
                missing.append(f"figure {f['id']}")
        for page in sorted({x["page"] for x in data["blocks"] if x["kind"] == "page"}):
            try:
                z.writestr(f"pages/{page}.jpg", page_scan(b["id"], page))
            except Exception as e:  # noqa: BLE001
                missing.append(f"page {page} ({e.__class__.__name__})")
    tmp.replace(out)
    size = out.stat().st_size
    print(f"{size / 1e6:7.1f} MB  {out.name}")
    if missing:
        print("            missing pictures:", ", ".join(missing[:8]), "…" if len(missing) > 8 else "")
    if size > GITHUB_LIMIT:
        print("            !! over 100 MB: too big for a GitHub repo")
    return out


def make_all(out: Path):
    out.mkdir(parents=True, exist_ok=True)
    with db.db() as con:
        for b in con.execute("SELECT * FROM books WHERE status='ready' ORDER BY title").fetchall():
            make(con, b, out)


def main():
    ap = argparse.ArgumentParser(description="Make .marginalia book files")
    ap.add_argument("book", nargs="?", help="book id, or part of the title")
    ap.add_argument("--all", action="store_true", help="every processed book")
    ap.add_argument("--out", default=str(ROOT / "book-files"))
    a = ap.parse_args()
    if bool(a.book) == a.all:
        ap.error("give a book id / title, or --all")
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    with db.db() as con:
        books = con.execute("SELECT * FROM books WHERE status='ready' ORDER BY title").fetchall()
        if a.book:
            q = a.book.lower()
            books = [b for b in books if b["id"] == q] or [b for b in books if q in b["title"].lower()]
            if len(books) != 1:
                names = "".join(f"\n  {b['id']}  {b['title']}" for b in books)
                sys.exit(f"{'No book matches' if not books else 'Several books match'} '{a.book}'.{names}")
        for b in books:
            make(con, b, out)
    print("Saved in", out)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
