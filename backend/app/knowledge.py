"""Phase 2: search, Ask-the-book, 'Where was I?' recaps, and the book's people / timeline / glossary."""
import asyncio
import json
import re
import traceback

from . import ai, db
from .config import BOOKS

STOP = set("""a an the of to in on for and or but is are was were be been being do does did what who whom whose which
when where why how this that these those it its as at by from with about into than then so such not no can could would
should will shall may might i me my we our you your he she they them his her their there here tell explain book author
says say said mean means meaning chapter please also any all some more most much many one""".split())
MINOR_RE = re.compile(r"^(cover|main title|title|half title|copyright|contents|table of contents|index|notes|"
                      r"notes and references|references|bibliography|acknowledg)", re.I)


# ------------------------------------------------------------------ helpers

def enrichment(book_id: str) -> dict:
    f = BOOKS / book_id / "enrichment.json"
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError:
            return {}
    return {}


def labels(con, book_id) -> list:
    row = con.execute("SELECT page_labels FROM books WHERE id=?", (book_id,)).fetchone()
    try:
        return json.loads(row["page_labels"] or "[]") if row else []
    except json.JSONDecodeError:
        return []


def label_of(lbls, page: int) -> str:
    return (lbls[page - 1] if 0 < page <= len(lbls) else "") or str(page)


def _terms(text: str) -> list[str]:
    words = [w for w in re.findall(r"[A-Za-z0-9]+", text.lower()) if w not in STOP and len(w) > 1]
    return list(dict.fromkeys(words))


def _fts(words, mode="OR"):
    return f" {mode} ".join(f'"{w}"' for w in words)


# ------------------------------------------------------------------ search

def search(con, book_id: str, q: str, limit=20, upto_seq: int | None = None, chapter: int | None = None):
    """Full-text search over the book's paragraphs. Quoted text = exact phrase; otherwise all words
    first, then any word. Returns passages with page labels and highlighted snippets."""
    q = q.strip()
    if not q:
        return []
    phrases = re.findall(r'"([^"]+)"', q)
    if phrases:
        queries = [" AND ".join('"' + p.replace('"', "") + '"' for p in phrases)]
    else:
        words = _terms(q) or [w.lower() for w in re.findall(r"[A-Za-z0-9]+", q)]
        if not words:
            return []
        queries = [_fts(words, "AND"), _fts(words, "OR")] if len(words) > 1 else [_fts(words)]
    lbls = labels(con, book_id)
    seen, out = set(), []
    for query in queries:
        sql = ("SELECT seq, page, chapter_idx, text, bm25(blocks_fts) AS score, "
               "snippet(blocks_fts, 0, '[[', ']]', '…', 28) AS snip FROM blocks_fts "
               "WHERE blocks_fts MATCH ? AND book_id = ?")
        params: list = [query, book_id]
        if upto_seq is not None:
            sql += " AND CAST(seq AS INTEGER) <= ?"
            params.append(upto_seq)
        if chapter is not None:
            sql += " AND CAST(chapter_idx AS INTEGER) = ?"
            params.append(chapter)
        sql += " ORDER BY score LIMIT ?"
        params.append(limit)
        try:
            rows = con.execute(sql, params).fetchall()
        except Exception:
            continue
        for r in rows:
            if r["seq"] in seen:
                continue
            seen.add(r["seq"])
            out.append(dict(seq=int(r["seq"]), page=int(r["page"]), chapter=int(r["chapter_idx"]),
                            label=label_of(lbls, int(r["page"])), snippet=r["snip"], text=r["text"]))
        if len(out) >= min(limit, 6):
            break
    return out[:limit]


def mentions(con, book_id: str, name: str, upto_seq=None):
    """Pages where a person/term is mentioned (by full name, else by surname)."""
    hits = search(con, book_id, f'"{name}"', limit=200, upto_seq=upto_seq)
    if not hits and " " in name.strip():
        hits = search(con, book_id, f'"{name.split()[-1]}"', limit=200, upto_seq=upto_seq)
    by_page = {}
    for h in hits:
        by_page.setdefault(h["page"], h)
    return sorted(by_page.values(), key=lambda h: h["seq"])


def locate_in_chapter(con, book_id, chapter: int, anchor: str):
    """Best place in a chapter for a timeline event: first passage mentioning its anchor text."""
    for q in ([f'"{anchor}"'] if anchor else []) + ([anchor] if anchor else []):
        hits = search(con, book_id, q, limit=1, chapter=chapter)
        if hits:
            return hits[0]["seq"], hits[0]["page"]
    row = con.execute("SELECT start_seq, start_page FROM chapters WHERE book_id=? AND idx=?",
                      (book_id, chapter)).fetchone()
    return (row["start_seq"], row["start_page"]) if row else (0, 1)


# ------------------------------------------------------------------ ask the book

async def ask(book_id: str, question: str, upto_seq: int | None, refresh=False):
    with db.db() as con:
        book = con.execute("SELECT title FROM books WHERE id=?", (book_id,)).fetchone()
        passages = search(con, book_id, question, limit=14, upto_seq=upto_seq)
        chapters = {r["idx"]: r["title"] for r in con.execute("SELECT idx, title FROM chapters WHERE book_id=?", (book_id,))}
    numbered = []
    for i, p in enumerate(passages, 1):
        p["id"] = i
        p["chapter_title"] = chapters.get(p["chapter"], "")
        numbered.append(f'[{i}] (page {p["label"]}, "{p["chapter_title"]}")\n{p["text"][:1100]}')
    limit_note = ("The reader has only read up to a certain point; these passages come only from that part, "
                  "so do not reveal anything beyond them.\n") if upto_seq is not None else ""
    prompt = f"""You are answering a reader's question about the book "{book['title']}".
{limit_note}Passages from the book (numbered):

{chr(10).join(numbered) if numbered else "(no matching passages were found)"}

Question: {question}

Answer using the passages. Cite them inline like [2] or [1][4] right after the claims they support.
If the passages do not answer the question, say so plainly; you may then add brief general background,
clearly labelled "Background (not from the book):". Attribute opinions to the author ("the author argues…").
Keep it concise: a short paragraph or a few bullets. Use Markdown only for bullets or bold."""
    answer, provider, cached = await ai.cached(["ask", 1, book_id, question.strip().lower(), upto_seq], prompt,
                                               refresh=refresh)
    used = {int(n) for n in re.findall(r"\[(\d+)\]", answer)}
    return {"answer": answer, "provider": provider, "cached": cached,
            "passages": [dict(id=p["id"], seq=p["seq"], page=p["page"], label=p["label"], chapter=p["chapter"],
                              chapter_title=p["chapter_title"], snippet=p["snippet"], cited=p["id"] in used)
                         for p in passages]}


# ------------------------------------------------------------------ recap

def recap(book_id: str):
    with db.db() as con:
        b = con.execute("SELECT pos_chapter, pos_seq, pos_page, pos_updated_at FROM books WHERE id=?", (book_id,)).fetchone()
        chs = [dict(r) for r in con.execute("SELECT idx, title, start_seq FROM chapters WHERE book_id=? ORDER BY idx", (book_id,))]
        last = [r["text"] for r in con.execute(
            "SELECT text FROM blocks WHERE book_id=? AND seq<=? AND kind='p' ORDER BY seq DESC LIMIT 2",
            (book_id, b["pos_seq"]))][::-1]
        lbls = labels(con, book_id)
    summaries = {**{str(k): v for k, v in _knowledge_shorts(book_id).items()}}
    read = [dict(idx=c["idx"], title=c["title"], short=summaries.get(str(c["idx"]), ""))
            for c in chs if c["idx"] < b["pos_chapter"] and not MINOR_RE.match(c["title"])]
    cur = next((c for c in chs if c["idx"] == b["pos_chapter"]), None)
    return {
        "last_read_at": b["pos_updated_at"],
        "chapter": dict(idx=cur["idx"], title=cur["title"], short=summaries.get(str(cur["idx"]), "")) if cur else None,
        "started": b["pos_seq"] > (cur["start_seq"] if cur else 0) + 1,
        "page_label": label_of(lbls, b["pos_page"] or 1),
        "previous": read[-3:],
        "last_paragraphs": last,
    }


def _knowledge_shorts(book_id):
    out = {}
    with db.db() as con:
        for r in con.execute("SELECT chapter_idx, data FROM summaries WHERE book_id=?", (book_id,)):
            try:
                out[r["chapter_idx"]] = json.loads(r["data"]).get("short", "")
            except (json.JSONDecodeError, AttributeError):
                pass
    for k, v in enrichment(book_id).get("chapters", {}).items():
        if v.get("short"):
            out[int(k)] = v["short"]
    return out


async def ai_recap(book_id: str):
    """'Previously…' recap of what the reader has read so far (never beyond their position)."""
    with db.db() as con:
        book = con.execute("SELECT title, pos_chapter, pos_seq FROM books WHERE id=?", (book_id,)).fetchone()
        ch = con.execute("SELECT title, start_seq FROM chapters WHERE book_id=? AND idx=?",
                         (book_id, book["pos_chapter"])).fetchone()
        text = "\n\n".join(r["text"] for r in con.execute(
            "SELECT text FROM blocks WHERE book_id=? AND seq>=? AND seq<=? AND kind IN ('p','h') ORDER BY seq",
            (book_id, ch["start_seq"], book["pos_seq"])))
    shorts = _knowledge_shorts(book_id)
    before = "\n".join(f"- {shorts[i]}" for i in sorted(shorts) if i < book["pos_chapter"] and shorts[i])[-4000:]
    prompt = f"""The reader is returning to the book "{book['title']}" after a break.
Earlier chapters, briefly:
{before or "(none)"}

The current chapter "{ch['title']}" so far (up to where they stopped):
\"\"\"{text[-24000:]}\"\"\"

Write a short "Previously…" recap so they can continue reading: 3-5 bullets on the most important points so far
(main argument, people, events, dates), then one line starting "You stopped at:" describing the exact point they
reached. Only use the text above; never reveal anything that comes later. Attribute claims to the author."""
    out, provider, _ = await ai.cached(["recap", 1, book_id, book["pos_seq"]], prompt)
    return {"recap": out, "provider": provider}


# ------------------------------------------------------------------ people / timeline / glossary

_jobs: dict[str, dict] = {}


def knowledge(book_id: str):
    enr = enrichment(book_id)
    if any(enr.get(k) for k in ("people", "timeline", "glossary", "places")):
        data, provider = {k: enr.get(k, []) for k in ("people", "timeline", "glossary", "places")}, "claude"
    else:
        with db.db() as con:
            row = con.execute("SELECT provider, data FROM knowledge WHERE book_id=?", (book_id,)).fetchone()
        data, provider = (json.loads(row["data"]), row["provider"]) if row else (None, None)
    if data:
        data = _resolve_locations(book_id, data)
    return {"data": data, "provider": provider, "job": _jobs.get(book_id)}


def _resolve_locations(book_id, data):
    """Attach seq/page (and printed page label) to timeline events, people and terms."""
    with db.db() as con:
        lbls = labels(con, book_id)
        for ev in data.get("timeline", []):
            if "seq" not in ev:
                ch = ev.get("chapter")
                if ch is not None:
                    ev["seq"], ev["page"] = locate_in_chapter(con, book_id, int(ch), str(ev.get("anchor") or ev.get("date") or ""))
            if ev.get("page"):
                ev["label"] = label_of(lbls, int(ev["page"]))
        items = ([(p, "name") for p in data.get("people", [])] + [(t, "term") for t in data.get("glossary", [])]
                 + [(pl, "name") for pl in data.get("places", []) or []])
        for item, key in items:
            if "seq" not in item:
                hits = mentions(con, book_id, item.get(key, ""))
                if hits:
                    item["seq"], item["page"], item["label"] = hits[0]["seq"], hits[0]["page"], hits[0]["label"]
                    item["seq_chapter"] = hits[0]["chapter"]
                    item["mention_count"] = len(hits)
    return data


EXTRACT_SPEC = """Reply with JSON only:
{"people": [{"name": "full name as commonly known", "description": "who they are and their role in this chapter, one sentence"}],
 "events": [{"date": "date as written, e.g. '19 January 1990' or '1669'", "year": 1990, "event": "what happened, one sentence", "anchor": "a short exact phrase or number from the text near this event"}],
 "terms": [{"term": "term or concept", "definition": "plain-English definition as used in this book"}],
 "places": [{"name": "place name as in the text", "description": "why it matters in this chapter, one sentence", "lat": 28.61, "lon": 77.21}]}
Include only real people (not groups), only events with a date or year (year must be a number, negative for BCE),
only terms a general reader may not know, and only real geographic places (cities, regions, sites, rivers)
with their approximate latitude/longitude. Up to 25 people, 25 events, 20 terms, 20 places."""


async def build_knowledge(book_id: str):
    """Extract people / events / terms chapter by chapter with the AI helpers, then merge."""
    job = _jobs[book_id] = {"done": 0, "total": 0, "error": ""}
    try:
        with db.db() as con:
            book = con.execute("SELECT title FROM books WHERE id=?", (book_id,)).fetchone()
            chs = [dict(r) for r in con.execute("SELECT idx, title FROM chapters WHERE book_id=? ORDER BY idx", (book_id,))
                   if not MINOR_RE.match(r["title"])]
            texts = {c["idx"]: "\n\n".join(r["text"] for r in con.execute(
                "SELECT text FROM blocks WHERE book_id=? AND chapter_idx=? AND kind IN ('p','h') ORDER BY seq",
                (book_id, c["idx"]))) for c in chs}
        job["total"] = len(chs)
        people, events, terms, places = {}, [], {}, {}
        provider = None
        for c in chs:
            text = texts[c["idx"]]
            if len(text.split()) < 60:
                job["done"] += 1
                continue
            limit = 60000 if ai.gemini_available() else 9000
            prompt = f'Book: "{book["title"]}"\nChapter: "{c["title"]}"\n\nChapter text:\n"""{text[:limit]}"""\n\n{EXTRACT_SPEC}'
            raw, provider = await ai.complete(prompt, want_json=True)
            data = ai.parse_json(raw)
            for p in data.get("people", []) or []:
                name = (p.get("name") or "").strip()
                if not name:
                    continue
                key = name.lower()
                entry = people.setdefault(key, {"name": name, "description": "", "chapters": []})
                if len(p.get("description", "")) > len(entry["description"]):
                    entry["description"] = p.get("description", "")
                if c["idx"] not in entry["chapters"]:
                    entry["chapters"].append(c["idx"])
            for e in data.get("events", []) or []:
                try:
                    year = int(e.get("year"))
                except (TypeError, ValueError):
                    continue
                events.append({"date": e.get("date") or str(year), "year": year, "event": e.get("event", ""),
                               "anchor": e.get("anchor", ""), "chapter": c["idx"]})
            for t in data.get("terms", []) or []:
                term = (t.get("term") or "").strip()
                if term and term.lower() not in terms:
                    terms[term.lower()] = {"term": term, "definition": t.get("definition", ""), "chapter": c["idx"]}
            for pl in data.get("places", []) or []:
                name = (pl.get("name") or "").strip()
                try:
                    lat, lon = float(pl.get("lat")), float(pl.get("lon"))
                except (TypeError, ValueError):
                    continue
                if not name or not (-90 <= lat <= 90 and -180 <= lon <= 180):
                    continue
                entry = places.setdefault(name.lower(), {"name": name, "description": pl.get("description", ""),
                                                         "lat": lat, "lon": lon, "chapters": []})
                if c["idx"] not in entry["chapters"]:
                    entry["chapters"].append(c["idx"])
            job["done"] += 1
            await asyncio.sleep(0.5)  # be gentle with the free tier's per-minute limit
        unique, seen = [], set()
        for e in events:  # the same event is often mentioned in several chapters: keep its first mention
            key = (e["year"], re.sub(r"[^a-z]", "", e["event"].lower())[:40])
            if key not in seen:
                seen.add(key)
                unique.append(e)
        result = {"people": sorted(people.values(), key=lambda p: (-len(p["chapters"]), p["name"])),
                  "timeline": unique, "glossary": sorted(terms.values(), key=lambda t: t["term"].lower()),
                  "places": sorted(places.values(), key=lambda p: (-len(p["chapters"]), p["name"]))}
        with db.db() as con:
            con.execute("INSERT OR REPLACE INTO knowledge(book_id, provider, data) VALUES (?,?,?)",
                        (book_id, provider, json.dumps(result, ensure_ascii=False)))
        _jobs.pop(book_id, None)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        job["error"] = str(e)[:300]
