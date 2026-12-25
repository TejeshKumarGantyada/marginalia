import asyncio
import hashlib
import json
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import pymupdf
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import ai, auth, db, epub, identify, ingest, knowledge, study
from .config import BOOKS, DATA, FRONTEND_DIST


@asynccontextmanager
async def lifespan(_app):
    db.init()
    ingest.start_worker()
    yield

app = FastAPI(title="Marginalia", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=2000)
app.include_router(study.router)
auth.install(app)  # no-op unless MARGINALIA_PASSWORD is set
IMG_CACHE = {"Cache-Control": "public, max-age=604800"}


def _book(con, book_id):
    row = con.execute("SELECT * FROM books WHERE id=?", (book_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Book not found")
    return row


def _enrichment(book_id) -> dict:
    f = BOOKS / book_id / "enrichment.json"
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8-sig"))  # tolerate BOM from Windows editors
        except json.JSONDecodeError:
            return {}
    return {}


# ------------------------------------------------------------------ library

@app.get("/api/books")
def list_books():
    with db.db() as con:
        rows = con.execute("SELECT b.*, (SELECT COUNT(*) FROM chapters c WHERE c.book_id=b.id) AS chapter_count "
                           "FROM books b ORDER BY COALESCE(opened_at, created_at) DESC").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/books")
async def upload(file: UploadFile = File(...)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in (".pdf", ".epub"):
        raise HTTPException(400, "Please upload a PDF or EPUB file")
    book_id = uuid.uuid4().hex[:12]
    folder = BOOKS / book_id
    folder.mkdir(parents=True)
    dest = folder / f"source{ext}"
    h = hashlib.sha256()
    with dest.open("wb") as out:
        while chunk := await file.read(1 << 20):
            h.update(chunk)
            out.write(chunk)
    digest = h.hexdigest()
    with db.db() as con:
        dup = con.execute("SELECT id FROM books WHERE file_hash=?", (digest,)).fetchone()
    if dup:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(409, "This book is already in your library")
    try:
        if ext == ".epub":
            ep = epub.EpubBook(dest)
            pages, meta = 0, {"title": ep.title, "author": ep.author}
        else:
            with pymupdf.open(dest) as doc:
                pages = len(doc)
                meta = doc.metadata or {}
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(400, f"That file could not be opened as {'an EPUB' if ext == '.epub' else 'a PDF'}")
    stem = Path(file.filename).stem
    title = (meta.get("title") or "").strip()
    if len(title) < 3 or title.lower() in {"untitled", stem.lower()} or re.search(r"\.(docx?|indd|pdf)$", title, re.I):
        title = re.sub(r"[_\-]+", " ", stem).strip()
    with db.db() as con:
        con.execute("INSERT INTO books(id, title, author, filename, file_hash, page_count, format) VALUES (?,?,?,?,?,?,?)",
                    (book_id, title, (meta.get("author") or "").strip(), file.filename, digest, pages, ext[1:]))
    try:
        ingest.render_cover(book_id)
    except Exception:
        pass
    ingest.enqueue(book_id)
    return {"id": book_id}


class BookPatch(BaseModel):
    title: str | None = None
    author: str | None = None


@app.patch("/api/books/{book_id}")
def patch_book(book_id: str, body: BookPatch):
    with db.db() as con:
        _book(con, book_id)
        if body.title is not None and body.title.strip():
            con.execute("UPDATE books SET title=?, title_source='user' WHERE id=?", (body.title.strip(), book_id))
        if body.author is not None:
            con.execute("UPDATE books SET author=? WHERE id=?", (body.author.strip(), book_id))
    return {"ok": True}


@app.delete("/api/books/{book_id}")
def delete_book(book_id: str):
    with db.db() as con:
        _book(con, book_id)
        con.execute("DELETE FROM blocks_fts WHERE book_id=?", (book_id,))
        con.execute("DELETE FROM books WHERE id=?", (book_id,))
    shutil.rmtree(BOOKS / book_id, ignore_errors=True)
    return {"ok": True}


@app.post("/api/books/{book_id}/reprocess")
def reprocess(book_id: str):
    with db.db() as con:
        _book(con, book_id)
    ingest.enqueue(book_id)
    return {"ok": True}


@app.post("/api/books/{book_id}/identify")
async def identify_book(book_id: str):
    """Read title/author from the book's pages and look up the real cover online."""
    with db.db() as con:
        _book(con, book_id)
        con.execute("UPDATE books SET title_source='auto' WHERE id=? AND title_source='user'", (book_id,))
    try:
        return await identify.identify(book_id)
    except Exception as e:  # network or AI trouble
        raise HTTPException(503, f"Couldn't look the book up right now ({e.__class__.__name__}). Try again later.")


@app.post("/api/books/{book_id}/cover/page")
def page_cover(book_id: str):
    identify.use_page_cover(book_id)
    return {"ok": True}


@app.get("/api/books/{book_id}/cover")
def cover(book_id: str):
    f = BOOKS / book_id / "cover.jpg"
    if not f.exists():
        try:
            ingest.render_cover(book_id)
        except Exception:
            raise HTTPException(404)
    return FileResponse(f, headers=IMG_CACHE)


# ------------------------------------------------------------------ reading

@app.get("/api/books/{book_id}")
def book_detail(book_id: str):
    with db.db() as con:
        book = dict(_book(con, book_id))
        book["chapters"] = [dict(r) for r in con.execute(
            "SELECT idx, title, start_seq, end_seq, start_page, end_page, words FROM chapters WHERE book_id=? ORDER BY idx",
            (book_id,))]
        book["figure_count"] = con.execute("SELECT COUNT(*) FROM figures WHERE book_id=?", (book_id,)).fetchone()[0]
        con.execute("UPDATE books SET opened_at=datetime('now') WHERE id=?", (book_id,))
    try:
        book["page_labels"] = json.loads(book.get("page_labels") or "[]")
    except json.JSONDecodeError:
        book["page_labels"] = []
    book["enriched"] = bool(_enrichment(book_id).get("chapters"))
    book["has_pages"] = ingest.has_original_pages(book_id)
    with db.db() as con:
        book["read_marks"] = {str(r["idx"]): bool(r["read"]) for r in
                              con.execute("SELECT idx, read FROM chapter_reads WHERE book_id=?", (book_id,))}
    return book


class ReadMark(BaseModel):
    read: bool


@app.put("/api/books/{book_id}/chapters/{idx}/read")
def mark_chapter(book_id: str, idx: int, m: ReadMark):
    """Mark one chapter as read / unread (overrides the automatic 'read up to my position')."""
    with db.db() as con:
        _book(con, book_id)
        con.execute("INSERT OR REPLACE INTO chapter_reads(book_id, idx, read) VALUES (?,?,?)", (book_id, idx, int(m.read)))
        if not m.read:
            con.execute("UPDATE books SET finished=0 WHERE id=?", (book_id,))
    return {"ok": True}


@app.put("/api/books/{book_id}/read")
def mark_book(book_id: str, m: ReadMark):
    """Mark the whole book as finished, or as unread (clears marks and goes back to the start)."""
    with db.db() as con:
        _book(con, book_id)
        con.execute("DELETE FROM chapter_reads WHERE book_id=?", (book_id,))
        if m.read:
            n = con.execute("SELECT COUNT(*) FROM chapters WHERE book_id=?", (book_id,)).fetchone()[0]
            con.executemany("INSERT INTO chapter_reads(book_id, idx, read) VALUES (?,?,1)", [(book_id, i) for i in range(n)])
            con.execute("UPDATE books SET finished=1 WHERE id=?", (book_id,))
        else:
            con.execute("UPDATE books SET finished=0, pos_chapter=0, pos_seq=0, pos_page=1, pos_updated_at=NULL WHERE id=?",
                        (book_id,))
    return {"ok": True}


@app.get("/api/books/{book_id}/overview")
def overview(book_id: str):
    """One-line overview per chapter (for the digital contents page)."""
    out = {}
    with db.db() as con:
        for r in con.execute("SELECT chapter_idx, data FROM summaries WHERE book_id=?", (book_id,)):
            try:
                out[str(r["chapter_idx"])] = json.loads(r["data"]).get("short", "")
            except (json.JSONDecodeError, AttributeError):
                pass
    for k, v in _enrichment(book_id).get("chapters", {}).items():
        if v.get("short"):
            out[k] = v["short"]
    return out


@app.get("/api/books/{book_id}/chapters/{idx}")
def chapter(book_id: str, idx: int):
    with db.db() as con:
        ch = con.execute("SELECT * FROM chapters WHERE book_id=? AND idx=?", (book_id, idx)).fetchone()
        if not ch:
            raise HTTPException(404, "Chapter not found")
        blocks = con.execute(
            "SELECT b.seq, b.page, b.kind, b.level, b.text, b.figure_id, f.width, f.height FROM blocks b "
            "LEFT JOIN figures f ON f.book_id=b.book_id AND f.id=b.figure_id "
            "WHERE b.book_id=? AND b.chapter_idx=? ORDER BY b.seq", (book_id, idx)).fetchall()
    return {"chapter": dict(ch), "blocks": [dict(b) for b in blocks]}


@app.get("/api/books/{book_id}/locate")
def locate(book_id: str, page: int):
    with db.db() as con:
        row = con.execute("SELECT chapter_idx, seq, page FROM blocks WHERE book_id=? AND page>=? ORDER BY seq LIMIT 1",
                          (book_id, page)).fetchone()
        if not row:
            row = con.execute("SELECT chapter_idx, seq, page FROM blocks WHERE book_id=? ORDER BY seq DESC LIMIT 1",
                              (book_id,)).fetchone()
    if not row:
        raise HTTPException(404)
    return {"chapter": row["chapter_idx"], "seq": row["seq"], "page": row["page"]}


class Position(BaseModel):
    chapter: int
    seq: int
    page: int


@app.put("/api/books/{book_id}/position")
def save_position(book_id: str, pos: Position):
    with db.db() as con:
        con.execute("UPDATE books SET pos_chapter=?, pos_seq=?, pos_page=?, pos_updated_at=datetime('now') WHERE id=?",
                    (pos.chapter, pos.seq, pos.page, book_id))
    return {"ok": True}


@app.get("/api/books/{book_id}/page/{page_no}")
def page_image(book_id: str, page_no: int, w: int = 1200):
    try:
        return FileResponse(ingest.render_page(book_id, page_no, w), headers=IMG_CACHE)
    except (IndexError, FileNotFoundError, RuntimeError):
        raise HTTPException(404, "Page not found")


@app.get("/api/books/{book_id}/figures")
def figures(book_id: str):
    with db.db() as con:
        rows = con.execute("SELECT id, page, seq, chapter_idx, caption, width, height FROM figures "
                           "WHERE book_id=? ORDER BY id", (book_id,)).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/books/{book_id}/figures/{fig_id}")
def figure_image(book_id: str, fig_id: int):
    f = BOOKS / book_id / "figures" / f"{fig_id}.png"
    if not f.exists():
        raise HTTPException(404)
    return FileResponse(f, headers=IMG_CACHE)


# ------------------------------------------------------------------ offline dictionary (WordNet)

DICT = DATA / "dictionary"


@app.get("/api/dict/{name}")
def dictionary_shard(name: str):
    """One shard of the offline dictionary (built by tools/build_dictionary.py); 'index' lists them."""
    if not re.fullmatch(r"[a-z_]{2}|index", name):
        raise HTTPException(404)
    f = DICT / f"{name}.json"
    if not f.exists():
        raise HTTPException(404, "Dictionary not built: run tools/build_dictionary.py" if name == "index" else "")
    return FileResponse(f, media_type="application/json", headers={"Cache-Control": "public, max-age=86400"})


# ------------------------------------------------------------------ AI

def _ai_error(e: Exception):
    raise HTTPException(503, str(e))


class DefineReq(BaseModel):
    book_id: str
    word: str
    sentence: str
    paragraph: str = ""
    refresh: bool = False
    cache_only: bool = False  # only a saved answer; never calls an AI


@app.post("/api/ai/define")
async def define(req: DefineReq):
    with db.db() as con:
        title = _book(con, req.book_id)["title"]
    try:
        result, provider, was_cached = await ai.define(title, req.word[:80], req.sentence[:1200], req.paragraph[:6000],
                                                       req.refresh, req.cache_only)
    except ai.AIError as e:
        _ai_error(e)
    return {"result": result, "provider": provider, "cached": was_cached}


class ExplainReq(BaseModel):
    book_id: str
    mode: str
    text: str
    paragraph: str = ""
    lang: str = "English"
    refresh: bool = False


@app.post("/api/ai/explain")
async def explain(req: ExplainReq):
    with db.db() as con:
        title = _book(con, req.book_id)["title"]
    try:
        result, provider, was_cached = await ai.explain(req.mode, title, req.text[:6000], req.paragraph[:6000],
                                                        req.lang[:40], req.refresh)
    except ai.AIError as e:
        _ai_error(e)
    return {"result": result, "provider": provider, "cached": was_cached}


def _chapter_text(con, book_id, idx):
    rows = con.execute("SELECT kind, text FROM blocks WHERE book_id=? AND chapter_idx=? ORDER BY seq",
                       (book_id, idx)).fetchall()
    out = []
    for r in rows:
        if r["kind"] == "h":
            out.append(f"\n## {r['text']}\n")
        elif r["kind"] == "fig":
            if r["text"]:
                out.append(f"[Figure: {r['text']}]")
        elif r["kind"] == "page":
            continue  # list pages (contents, notes, index) shown as images
        else:
            out.append(r["text"])
    return "\n\n".join(out)


@app.get("/api/books/{book_id}/chapters/{idx}/summary")
def get_summary(book_id: str, idx: int):
    enr = _enrichment(book_id).get("chapters", {}).get(str(idx))
    if enr:
        return {"summary": enr, "provider": "claude"}
    with db.db() as con:
        row = con.execute("SELECT provider, data FROM summaries WHERE book_id=? AND chapter_idx=?",
                          (book_id, idx)).fetchone()
    if row:
        return {"summary": json.loads(row["data"]), "provider": row["provider"]}
    return {"summary": None, "provider": None}


@app.post("/api/books/{book_id}/chapters/{idx}/summary")
async def make_summary(book_id: str, idx: int):
    with db.db() as con:
        book = _book(con, book_id)
        ch = con.execute("SELECT title FROM chapters WHERE book_id=? AND idx=?", (book_id, idx)).fetchone()
        if not ch:
            raise HTTPException(404, "Chapter not found")
        text = _chapter_text(con, book_id, idx)
    if len(text.split()) < 40:
        raise HTTPException(400, "This chapter is too short to summarise")
    try:
        summary, provider = await ai.summarize(book["title"], ch["title"], text)
    except ai.AIError as e:
        _ai_error(e)
    with db.db() as con:
        con.execute("INSERT OR REPLACE INTO summaries(book_id, chapter_idx, provider, data) VALUES (?,?,?,?)",
                    (book_id, idx, provider, json.dumps(summary, ensure_ascii=False)))
    return {"summary": summary, "provider": provider}


# ------------------------------------------------------------------ phase 2: search, ask, recap, knowledge

@app.get("/api/books/{book_id}/search")
def search_book(book_id: str, q: str, upto: int | None = None):
    with db.db() as con:
        _book(con, book_id)
        return knowledge.search(con, book_id, q, limit=40, upto_seq=upto)


@app.get("/api/books/{book_id}/mentions")
def book_mentions(book_id: str, name: str, upto: int | None = None):
    with db.db() as con:
        return knowledge.mentions(con, book_id, name, upto_seq=upto)


class AskReq(BaseModel):
    question: str
    upto_seq: int | None = None
    refresh: bool = False


@app.post("/api/books/{book_id}/ask")
async def ask_book(book_id: str, req: AskReq):
    with db.db() as con:
        _book(con, book_id)
    if not req.question.strip():
        raise HTTPException(400, "Please type a question")
    try:
        return await knowledge.ask(book_id, req.question[:500], req.upto_seq, req.refresh)
    except ai.AIError as e:
        _ai_error(e)


@app.get("/api/books/{book_id}/recap")
def get_recap(book_id: str):
    with db.db() as con:
        _book(con, book_id)
    return knowledge.recap(book_id)


@app.post("/api/books/{book_id}/recap")
async def make_recap(book_id: str):
    try:
        return await knowledge.ai_recap(book_id)
    except ai.AIError as e:
        _ai_error(e)


@app.get("/api/books/{book_id}/knowledge")
def get_knowledge(book_id: str):
    with db.db() as con:
        _book(con, book_id)
    return knowledge.knowledge(book_id)


@app.post("/api/books/{book_id}/knowledge")
async def build_knowledge(book_id: str):
    with db.db() as con:
        _book(con, book_id)
    job = knowledge._jobs.get(book_id)
    if job and not job.get("error"):
        return {"started": False, "job": job}
    asyncio.create_task(knowledge.build_knowledge(book_id))
    return {"started": True}


@app.get("/api/status")
async def status():
    return await ai.status()


# ------------------------------------------------------------------ frontend

if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
