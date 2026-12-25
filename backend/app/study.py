"""Phase 3: vocabulary notebook (spaced repetition), highlights & notes, links across books, library search."""
import json
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from . import db, knowledge

router = APIRouter(prefix="/api")


def _now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _ts(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")


# ------------------------------------------------------------------ vocabulary

class VocabIn(BaseModel):
    book_id: str
    word: str
    base_form: str = ""
    part_of_speech: str = ""
    meaning: str = ""
    general: str = ""
    note: str = ""
    sentence: str = ""
    chapter: int | None = None
    seq: int | None = None
    page: int | None = None


def _vkey(word: str) -> str:
    return re.sub(r"\s+", " ", word.strip().lower())


@router.post("/vocab")
def save_word(v: VocabIn):
    """Save (or refresh) a looked-up word. Called automatically whenever a meaning is shown."""
    with db.db() as con:
        row = con.execute("SELECT id FROM vocab WHERE book_id=? AND word_key=?", (v.book_id, _vkey(v.word))).fetchone()
        if row:
            con.execute("UPDATE vocab SET meaning=COALESCE(NULLIF(?,''), meaning), general=COALESCE(NULLIF(?,''), general),"
                        " note=COALESCE(NULLIF(?,''), note), base_form=COALESCE(NULLIF(?,''), base_form) WHERE id=?",
                        (v.meaning, v.general, v.note, v.base_form, row["id"]))
            return {"id": row["id"], "new": False}
        cur = con.execute(
            "INSERT INTO vocab(book_id, word, word_key, base_form, part_of_speech, meaning, general, note, sentence,"
            " chapter_idx, seq, page) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (v.book_id, v.word.strip(), _vkey(v.word), v.base_form, v.part_of_speech, v.meaning, v.general, v.note,
             v.sentence, v.chapter, v.seq, v.page))
        return {"id": cur.lastrowid, "new": True}


@router.get("/vocab/check")
def check_word(book_id: str, word: str):
    """Is this word already in the vocabulary notebook? -> {id} or {id: null}"""
    with db.db() as con:
        row = con.execute("SELECT id FROM vocab WHERE book_id=? AND word_key=?", (book_id, _vkey(word))).fetchone()
    return {"id": row["id"] if row else None}


@router.delete("/vocab")
def delete_all_words(book_id: str | None = None):
    """Delete every saved word (or only one book's words)."""
    with db.db() as con:
        if book_id:
            n = con.execute("DELETE FROM vocab WHERE book_id=?", (book_id,)).rowcount
        else:
            n = con.execute("DELETE FROM vocab").rowcount
    return {"deleted": n}


@router.get("/vocab")
def list_words(book_id: str | None = None):
    with db.db() as con:
        sql = ("SELECT v.*, b.title AS book_title, b.page_labels FROM vocab v LEFT JOIN books b ON b.id=v.book_id")
        rows = con.execute(sql + (" WHERE v.book_id=?" if book_id else "") + " ORDER BY v.created_at DESC",
                           (book_id,) if book_id else ()).fetchall()
        due = con.execute("SELECT COUNT(*) FROM vocab WHERE due_at <= ?", (_ts(_now()),)).fetchone()[0]
    out = []
    for r in rows:
        d = dict(r)
        labels = json.loads(d.pop("page_labels") or "[]")
        d["label"] = knowledge.label_of(labels, d["page"]) if d.get("page") else ""
        out.append(d)
    return {"words": out, "due": due}


@router.get("/vocab/due")
def due_words(limit: int = 30):
    now = _ts(_now())
    with db.db() as con:
        rows = con.execute("SELECT v.*, b.title AS book_title FROM vocab v LEFT JOIN books b ON b.id=v.book_id "
                           "WHERE v.due_at <= ? ORDER BY v.due_at LIMIT ?", (now, limit)).fetchall()
    return [dict(r) | {"preview": {g: _describe(_schedule(dict(r), g)[0]) for g in GRADES}} for r in rows]


GRADES = ("again", "hard", "good", "easy")


def _schedule(card: dict, grade: str):
    """Simplified SM-2. Returns (interval_days, ease, reps, lapses)."""
    interval, ease, reps, lapses = card["interval_days"] or 0, card["ease"] or 2.5, card["reps"] or 0, card["lapses"] or 0
    if grade == "again":
        return 10 / 1440, max(1.3, ease - 0.2), 0, lapses + 1
    if grade == "hard":
        return max(1.0, interval * 1.2 if reps else 1.0), max(1.3, ease - 0.15), reps + 1, lapses
    if grade == "good":
        nxt = 1.0 if reps == 0 else 3.0 if reps == 1 else interval * ease
        return nxt, ease, reps + 1, lapses
    nxt = 4.0 if reps == 0 else interval * ease * 1.3
    return nxt, ease + 0.15, reps + 1, lapses


def _describe(days: float) -> str:
    if days < 1 / 24:
        return f"{round(days * 1440)} min"
    if days < 1:
        return f"{round(days * 24)} h"
    if days < 30:
        return f"{round(days)} d"
    return f"{round(days / 30)} mo"


class ReviewIn(BaseModel):
    grade: str


@router.post("/vocab/{word_id}/review")
def review(word_id: int, r: ReviewIn):
    if r.grade not in GRADES:
        raise HTTPException(400, "Unknown grade")
    with db.db() as con:
        card = con.execute("SELECT * FROM vocab WHERE id=?", (word_id,)).fetchone()
        if not card:
            raise HTTPException(404)
        interval, ease, reps, lapses = _schedule(dict(card), r.grade)
        due = _now() + timedelta(days=interval)
        con.execute("UPDATE vocab SET interval_days=?, ease=?, reps=?, lapses=?, due_at=? WHERE id=?",
                    (interval, ease, reps, lapses, _ts(due), word_id))
    return {"due_at": _ts(due), "in": _describe(interval)}


@router.delete("/vocab/{word_id}")
def delete_word(word_id: int):
    with db.db() as con:
        con.execute("DELETE FROM vocab WHERE id=?", (word_id,))
    return {"ok": True}


# ------------------------------------------------------------------ highlights & notes

class HighlightIn(BaseModel):
    seq: int
    start: int
    end: int
    text: str
    color: str = "yellow"
    note: str = ""


class HighlightPatch(BaseModel):
    color: str | None = None
    note: str | None = None


COLORS = {"yellow", "green", "blue", "pink"}


@router.get("/books/{book_id}/highlights")
def list_highlights(book_id: str):
    with db.db() as con:
        labels = knowledge.labels(con, book_id)
        rows = con.execute('SELECT * FROM highlights WHERE book_id=? ORDER BY seq, start', (book_id,)).fetchall()
    return [dict(r) | {"label": knowledge.label_of(labels, r["page"] or 1)} for r in rows]


@router.post("/books/{book_id}/highlights")
def add_highlight(book_id: str, h: HighlightIn):
    if h.color not in COLORS:
        h.color = "yellow"
    with db.db() as con:
        blk = con.execute("SELECT chapter_idx, page, text FROM blocks WHERE book_id=? AND seq=?", (book_id, h.seq)).fetchone()
        if not blk:
            raise HTTPException(404, "Passage not found")
        start, end = max(0, h.start), min(len(blk["text"]), h.end)
        if end <= start:
            raise HTTPException(400, "Empty highlight")
        cur = con.execute('INSERT INTO highlights(book_id, seq, start, "end", text, color, note, chapter_idx, page)'
                          " VALUES (?,?,?,?,?,?,?,?,?)",
                          (book_id, h.seq, start, end, blk["text"][start:end], h.color, h.note, blk["chapter_idx"], blk["page"]))
        return {"id": cur.lastrowid}


@router.patch("/highlights/{hl_id}")
def edit_highlight(hl_id: int, p: HighlightPatch):
    with db.db() as con:
        if p.color in COLORS:
            con.execute("UPDATE highlights SET color=? WHERE id=?", (p.color, hl_id))
        if p.note is not None:
            con.execute("UPDATE highlights SET note=? WHERE id=?", (p.note.strip(), hl_id))
    return {"ok": True}


@router.delete("/highlights/{hl_id}")
def delete_highlight(hl_id: int):
    with db.db() as con:
        con.execute("DELETE FROM highlights WHERE id=?", (hl_id,))
    return {"ok": True}


@router.get("/books/{book_id}/notes.md")
def export_notes(book_id: str):
    """All highlights and notes of a book as a Markdown file, by chapter."""
    with db.db() as con:
        book = con.execute("SELECT title, author FROM books WHERE id=?", (book_id,)).fetchone()
        if not book:
            raise HTTPException(404)
        labels = knowledge.labels(con, book_id)
        chapters = {r["idx"]: r["title"] for r in con.execute("SELECT idx, title FROM chapters WHERE book_id=?", (book_id,))}
        hls = con.execute("SELECT * FROM highlights WHERE book_id=? ORDER BY seq, start", (book_id,)).fetchall()
        words = con.execute("SELECT word, meaning FROM vocab WHERE book_id=? ORDER BY word_key", (book_id,)).fetchall()
    out = [f"# {book['title']}", f"*{book['author']}*" if book["author"] else "", "",
           f"Highlights and notes exported from Marginalia on {_now():%d %B %Y}.", ""]
    last_ch = None
    for h in hls:
        if h["chapter_idx"] != last_ch:
            last_ch = h["chapter_idx"]
            out += ["", f"## {chapters.get(last_ch, 'Chapter')}", ""]
        out.append(f"> {h['text'].strip()}")
        out.append(f"> — p. {knowledge.label_of(labels, h['page'] or 1)}")
        if h["note"]:
            out += ["", f"**Note:** {h['note']}"]
        out.append("")
    if words:
        out += ["", "## Vocabulary", ""] + [f"- **{w['word']}** — {w['meaning']}" for w in words]
    name = re.sub(r"[^A-Za-z0-9]+", "-", book["title"]).strip("-")[:60] or "notes"
    return Response("\n".join(out).strip() + "\n", media_type="text/markdown; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}-notes.md"'})


# ------------------------------------------------------------------ across books

def _ekey(name: str) -> str:
    n = re.sub(r"^(st|dr|sir|swami|guru|chhatrapati|mr|mrs|ms)\.?\s+", "", name.lower().strip())
    return re.sub(r"[^a-z0-9]+", " ", n).strip()


def _chapter_of(book_id: str, item: dict) -> int:
    if item.get("seq") is not None:
        with db.db() as con:
            r = con.execute("SELECT chapter_idx FROM blocks WHERE book_id=? AND seq=?", (book_id, item["seq"])).fetchone()
        if r:
            return r["chapter_idx"]
    return item.get("chapter", (item.get("chapters") or [0])[0])


@router.get("/links")
def cross_links():
    """People, terms and places that appear in more than one book: {kind: {key: [{book_id, title}]}}."""
    with db.db() as con:
        books = con.execute("SELECT id, title FROM books WHERE status='ready'").fetchall()
    index: dict[str, dict[str, list]] = {"people": {}, "glossary": {}, "places": {}}
    for b in books:
        k = knowledge.knowledge(b["id"]).get("data") or {}
        for kind, field in (("people", "name"), ("glossary", "term"), ("places", "name")):
            for item in k.get(kind, []) or []:
                key = _ekey(item.get(field, ""))
                if key:
                    lst = index[kind].setdefault(key, [])
                    if all(x["book_id"] != b["id"] for x in lst):
                        lst.append({"book_id": b["id"], "title": b["title"], "seq": item.get("seq"),
                                    "label": item.get("label", ""), "chapter": _chapter_of(b["id"], item)})
    return {kind: {k: v for k, v in d.items() if len(v) > 1} for kind, d in index.items()}


@router.get("/search")
def search_library(q: str):
    """Search every book in the library."""
    with db.db() as con:
        books = con.execute("SELECT id, title FROM books WHERE status='ready'").fetchall()
        out = []
        for b in books:
            hits = knowledge.search(con, b["id"], q, limit=8)
            if hits:
                out.append({"book_id": b["id"], "title": b["title"], "hits": hits})
    out.sort(key=lambda g: -len(g["hits"]))
    return out
