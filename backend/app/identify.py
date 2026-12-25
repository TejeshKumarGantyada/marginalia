"""Work out a book's real title and author from its own pages, then find its cover online.

1. Title/author from the first pages (cover, title page) — with the AI helpers when available,
   otherwise from the biggest text on the first pages; the PDF's metadata is a fallback.
2. Look the book up on Open Library, then Google Books (free, no key) for the canonical spelling
   and a good cover image. The scanned first page stays available as 'cover_page.jpg'.
Titles the reader typed themselves (title_source = 'user') are never overwritten.
"""
import asyncio
import json
import re
import shutil
from difflib import SequenceMatcher

import httpx
import pymupdf

from . import ai, config, db, ingest
from .config import BOOKS

UA = {"User-Agent": "Marginalia/0.1 (personal reading app)"}


class LookupBusy(Exception):
    pass


def _sim(a: str, b: str) -> float:
    n = lambda s: re.sub(r"[^a-z0-9 ]+", "", (s or "").lower()).strip()
    return SequenceMatcher(None, n(a), n(b)).ratio()


def _front_text(con, book_id: str, pages: int = 4) -> str:
    rows = con.execute("SELECT page, kind, text FROM blocks WHERE book_id=? AND page<=? AND kind IN ('p','h') ORDER BY seq",
                       (book_id, pages)).fetchall()
    return "\n".join(f"[p{r['page']}{' heading' if r['kind'] == 'h' else ''}] {r['text']}" for r in rows)[:4000]


async def _from_pages(book_id: str) -> dict:
    if ingest.source_path(book_id).suffix == ".epub":  # EPUBs carry a reliable title/author
        from .epub import EpubBook
        try:
            ep = EpubBook(ingest.source_path(book_id))
            if ep.title:
                return {"title": ep.title, "subtitle": "", "author": ep.author}
        except Exception:
            pass
    with db.db() as con:
        book = con.execute("SELECT filename FROM books WHERE id=?", (book_id,)).fetchone()
        text = _front_text(con, book_id)
    try:
        with pymupdf.open(ingest.source_path(book_id)) as doc:
            meta = doc.metadata or {}
    except Exception:
        meta = {}
    # the file name is often wrong ("Hindhus in a …"): only mention it when the pages say almost nothing
    hint = f"PDF metadata: title={meta.get('title')!r}, author={meta.get('author')!r}."
    if len(text) < 80:
        hint += f" File name: {book['filename']!r}."
    prompt = f"""These are the first pages of a book (cover, title page, copyright page), read by OCR so there may be typos.
{hint}

{text}

What is the book's real title, subtitle and author, exactly as printed on the cover / title page
(do not add or drop words such as "a" or "the")? Fix only obvious OCR typos. Reply with JSON only:
{{"title": "...", "subtitle": "... or empty", "author": "... or empty", "confident": true/false}}"""
    try:
        raw, _ = await ai.complete(prompt, want_json=True)
        d = ai.parse_json(raw)
        if d.get("title"):
            return {"title": d["title"].strip(), "subtitle": (d.get("subtitle") or "").strip(),
                    "author": (d.get("author") or "").strip()}
    except ai.AIError:
        pass
    # no AI: biggest heading on the first pages, metadata author
    with db.db() as con:
        h = con.execute("SELECT text FROM blocks WHERE book_id=? AND page<=3 AND kind='h' ORDER BY level, seq LIMIT 1",
                        (book_id,)).fetchone()
    return {"title": (h["text"] if h else meta.get("title") or "").strip(), "subtitle": "",
            "author": (meta.get("author") or "").strip()}


async def _open_library(c: httpx.AsyncClient, title: str, author: str):
    params = {"title": title, "limit": 8, "fields": "title,subtitle,author_name,cover_i,first_publish_year,isbn"}
    if author:
        params["author"] = author
    r = await c.get("https://openlibrary.org/search.json", params=params)
    if r.status_code != 200:
        return None
    docs = r.json().get("docs", [])
    if not docs:  # broader search: title and author words anywhere
        r = await c.get("https://openlibrary.org/search.json",
                        params={"q": f"{title} {author}".strip(), "limit": 8, "fields": params["fields"]})
        docs = r.json().get("docs", []) if r.status_code == 200 else []
    best, score = None, 0.0
    for d in docs:
        s = _sim(title, d.get("title", "")) + (0.5 * _sim(author, (d.get("author_name") or [""])[0]) if author else 0)
        if d.get("cover_i"):
            s += 0.1
        if s > score:
            best, score = d, s
    if not best or _sim(title, best.get("title", "")) < 0.6:
        return None
    return {"title": best.get("title", ""), "author": (best.get("author_name") or [""])[0],
            "year": best.get("first_publish_year"),
            "cover_url": f"https://covers.openlibrary.org/b/id/{best['cover_i']}-L.jpg?default=false" if best.get("cover_i") else None,
            "source": "Open Library"}


async def _google_books(c: httpx.AsyncClient, title: str, author: str):
    q = f'intitle:"{title}"' + (f' inauthor:"{author}"' if author else "")
    params = {"q": q, "maxResults": 8, "printType": "books"}
    if config.GOOGLE_BOOKS_API_KEY:
        params["key"] = config.GOOGLE_BOOKS_API_KEY
    r = await c.get("https://www.googleapis.com/books/v1/volumes", params=params)
    if r.status_code == 429:
        raise LookupBusy("Google Books' free daily limit is used up; try again tomorrow, or add GOOGLE_BOOKS_API_KEY to .env")
    if r.status_code != 200:
        return None
    best, score = None, 0.0
    for it in r.json().get("items", []):
        v = it.get("volumeInfo", {})
        s = _sim(title, v.get("title", "")) + (0.5 * _sim(author, (v.get("authors") or [""])[0]) if author else 0)
        if v.get("imageLinks"):
            s += 0.1
        if s > score:
            best, score = v, s
    if not best or _sim(title, best.get("title", "")) < 0.6:
        return None
    img = (best.get("imageLinks") or {})
    url = img.get("extraLarge") or img.get("large") or img.get("medium") or img.get("thumbnail")
    if url:
        url = url.replace("http://", "https://").replace("&edge=curl", "")
        if "zoom=" in url and not img.get("large"):
            url = re.sub(r"zoom=\d", "zoom=3", url)  # bigger rendition when available
    return {"title": best.get("title", ""), "author": (best.get("authors") or [""])[0],
            "year": (best.get("publishedDate") or "")[:4] or None, "cover_url": url, "source": "Google Books"}


async def _fetch_cover(c: httpx.AsyncClient, url: str) -> bytes | None:
    try:
        r = await c.get(url, follow_redirects=True)
    except httpx.HTTPError:
        return None
    if r.status_code != 200 or len(r.content) < 4000:
        return None
    try:
        pix = pymupdf.Pixmap(r.content)
        if pix.height < 250 or pix.width < 150:
            return None
    except Exception:
        return None
    return r.content


async def identify(book_id: str, use_online_cover: bool = True) -> dict:
    found = await _from_pages(book_id)
    title, author = found["title"], found["author"]
    result = {"from_pages": found, "online": None, "cover": None, "note": ""}
    online = None
    if title:
        try:
            async with httpx.AsyncClient(timeout=20, headers=UA) as c:
                online = await _open_library(c, title, author)
                if not online or not online.get("cover_url"):
                    try:
                        g = await _google_books(c, title, author)
                    except LookupBusy as e:
                        g, result["note"] = None, str(e)
                    if g and (not online or g.get("cover_url")):
                        online = {**(online or {}), **{k: v for k, v in g.items() if v}} if online else g
                cover = await _fetch_cover(c, online["cover_url"]) if (online and online.get("cover_url") and use_online_cover) else None
        except httpx.HTTPError:
            cover = None
    else:
        cover = None
    result["online"] = online

    folder = BOOKS / book_id
    if cover:
        page_cover = folder / "cover_page.jpg"
        if not page_cover.exists() and (folder / "cover.jpg").exists():
            shutil.copy(folder / "cover.jpg", page_cover)  # keep the scanned first page
        (folder / "cover.jpg").write_bytes(cover)
        result["cover"] = online.get("source")

    # online spelling wins when it clearly matches what the pages say
    final_title = title
    if online and online.get("title") and _sim(title, online["title"]) >= 0.75:
        final_title = online["title"]
    if found.get("subtitle") and found["subtitle"].lower() not in final_title.lower() and len(final_title) < 60:
        pass  # keep the main title short; the subtitle is stored separately
    final_author = (online or {}).get("author") or author
    if author and final_author and _sim(author, final_author) < 0.5:
        final_author = author  # the online match is probably a different author
    with db.db() as con:
        row = con.execute("SELECT title_source, cover_version FROM books WHERE id=?", (book_id,)).fetchone()
        sets, vals = [], []
        if row["title_source"] != "user" and final_title:
            sets += ["title=?", "author=?", "title_source='auto'"]
            vals += [final_title, final_author or ""]
        if cover:
            sets += ["cover_version=?", "cover_source=?"]
            vals += [(row["cover_version"] or 0) + 1, online.get("source", "online")]
        sets.append("book_info=?")
        vals.append(json.dumps({"subtitle": found.get("subtitle", ""), "year": (online or {}).get("year"),
                                "online_source": (online or {}).get("source")}, ensure_ascii=False))
        con.execute(f"UPDATE books SET {', '.join(sets)} WHERE id=?", (*vals, book_id))
    result.update(title=final_title, author=final_author)
    return result


def use_page_cover(book_id: str):
    """Go back to the scanned first page as the cover."""
    folder = BOOKS / book_id
    if (folder / "cover_page.jpg").exists():
        shutil.copy(folder / "cover_page.jpg", folder / "cover.jpg")
        with db.db() as con:
            con.execute("UPDATE books SET cover_version=COALESCE(cover_version,0)+1, cover_source='page' WHERE id=?", (book_id,))


def identify_sync(book_id: str):
    """For the processing worker thread (no event loop there)."""
    try:
        asyncio.run(identify(book_id))
    except Exception:  # never let this break processing
        pass
