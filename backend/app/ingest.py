"""PDF -> structured digital book.

Steps: text layer or OCR per page -> lines -> paragraphs -> header/footer removal ->
headings -> figures (with captions) -> paragraph joining across pages -> chapters -> DB.
"""
import json
import queue
import re
import threading
import traceback
import unicodedata
from collections import Counter

import numpy as np
import pymupdf

from . import db
from .cleanup import BookSpeller, FootnoteSequencer, clean_ocr_text, clean_pdf_text, fix_drop_caps, zf
from .config import BOOKS

TERMINAL = tuple('.!?:;"”’)]…')
CAPTION_RE = re.compile(r"^(fig(ure)?s?\.?|plate|map|table|illustration|diagram|chart|photo(graph)?)\s*[\dIVXLC]", re.I)
CHAPTER_RE = re.compile(
    r"^(chapter|part|book|section|prologue|epilogue|introduction|preface|foreword|afterword|"
    r"conclusion|appendix|contents|index|bibliography|notes|acknowledg)\b", re.I)
PAGENUM_RE = re.compile(r"^(page\s*)?[\divxlcdm]{1,6}$", re.I)
OCR_ZOOM = 2.0          # ~144 dpi render of the page for OCR
MIN_FIG_PT = 60         # ignore images smaller than this (points)

_ocr_engine = None


def _ocr():
    """Word-level OCR (OnnxTR). It reads each word separately, so curved lines in phone photos
    of book pages survive far better than with line-level OCR."""
    global _ocr_engine
    if _ocr_engine is None:
        import truststore  # verify model downloads against the Windows certificate store
        truststore.inject_into_ssl()
        from onnxtr.models import ocr_predictor
        _ocr_engine = ocr_predictor(det_arch="fast_base", reco_arch="crnn_vgg16_bn",
                                    assume_straight_pages=False, detect_orientation=False,
                                    straighten_pages=False)
    return _ocr_engine


def clean(s: str) -> str:
    s = unicodedata.normalize("NFKC", s).replace("­", "")
    return re.sub(r"\s+", " ", s).strip()


def join_text(a: str, b: str) -> str:
    """Join two text fragments, repairing words hyphenated across a line break."""
    a, b = a.rstrip(), b.lstrip()
    if not a:
        return b
    if not b:
        return a
    if a.endswith("-") and not a.endswith(" -"):
        if b[:1].islower():
            return a[:-1] + b          # hyphen-ated word split across lines
        if b[:1].isupper():
            return a + b               # compound like post-Independence
    return a + " " + b


# ---------------------------------------------------------------- lines

def _merge_same_row(lines):
    """PDF 'lines' that sit on the same visual row become one line."""
    out = []
    for ln in lines:
        if out:
            p = out[-1]
            h = max(p["y1"] - p["y0"], 1)
            if ln["y0"] < p["y1"] - 0.5 * h and ln["y1"] > p["y0"] + 0.5 * h and ln["x0"] >= p["x0"]:
                p["text"] = p["text"].rstrip() + " " + ln["text"].lstrip()
                p["x1"] = max(p["x1"], ln["x1"])
                p["y0"], p["y1"] = min(p["y0"], ln["y0"]), max(p["y1"], ln["y1"])
                p["chars"] += ln["chars"]
                p["bold_chars"] += ln["bold_chars"]
                continue
        out.append(dict(ln))
    return out


def group_lines(lines, size_tol=0.15):
    """Split a run of lines into paragraphs using gaps, indentation, short last lines and size changes."""
    lines = [l for l in _merge_same_row(lines) if l["text"].strip()]
    if not lines:
        return []
    left = min(l["x0"] for l in lines)
    right = max(l["x1"] for l in lines)
    width = max(right - left, 1)
    groups, cur = [], [lines[0]]
    for prev, ln in zip(lines, lines[1:]):
        h = max(prev["y1"] - prev["y0"], 1)
        em = max(prev["size"], h * 0.8)
        gap = ln["y0"] - prev["y1"]
        indent = em * 0.9 < (ln["x0"] - left) < width * 0.3
        short_prev = prev["x1"] < right - 2.5 * em and prev["text"].rstrip().endswith(TERMINAL)
        size_change = abs(ln["size"] - prev["size"]) > size_tol * max(prev["size"], 1)
        if gap > 0.9 * h or indent or short_prev or size_change:
            groups.append(cur)
            cur = [ln]
        else:
            cur.append(ln)
    groups.append(cur)

    paras = []
    for g in groups:
        text = ""
        for l in g:
            text = join_text(text, l["text"])
        text = clean(text)
        if not text:
            continue
        chars = sum(l["chars"] for l in g) or 1
        size = sorted(l["size"] for l in g)[len(g) // 2]
        paras.append(dict(
            text=text, size=size, nlines=len(g),
            bold=sum(l["bold_chars"] for l in g) / chars > 0.6,
            x0=min(l["x0"] for l in g), y0=min(l["y0"] for l in g),
            x1=max(l["x1"] for l in g), y1=max(l["y1"] for l in g),
        ))
    return paras


def pdf_paragraphs(page):
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    d = page.get_text("dict", flags=flags)
    paras = []
    for b in d["blocks"]:
        if b.get("type") != 0:
            continue
        lines = []
        for l in b["lines"]:
            spans = [s for s in l["spans"] if s["text"]]
            text = "".join(s["text"] for s in spans)
            if not text.strip():
                continue
            sizes = Counter()
            bold = 0
            for s in spans:
                n = len(s["text"].strip())
                sizes[round(s["size"], 1)] += n
                if s["flags"] & 16:
                    bold += n
            x0, y0, x1, y1 = l["bbox"]
            lines.append(dict(text=text, x0=x0, y0=y0, x1=x1, y1=y1,
                              size=sizes.most_common(1)[0][0] if sizes else 0,
                              chars=len(text.strip()), bold_chars=bold))
        paras += group_lines(lines)
    return paras


def _bounds(geom, w, h):
    pts = np.asarray(geom, dtype=float).reshape(-1, 2)
    return pts[:, 0].min() * w, pts[:, 1].min() * h, pts[:, 0].max() * w, pts[:, 1].max() * h


OCR_CACHE_VERSION = "onnxtr-fast_base-crnn_vgg16_bn-z2"


def ocr_paragraphs(page, cache=None):
    """OCR a page into paragraphs. `cache` (dict) stores raw OCR lines per page so re-processing
    after cleanup improvements does not need to run OCR again."""
    key = str(page.number)
    W, H = page.rect.width, page.rect.height
    if cache is not None and key in cache:
        lines = [dict(l) for l in cache[key]]
    else:
        lines = _ocr_lines(page, W, H)
        if cache is not None:
            cache[key] = lines
    heads = [l["text"] for l in lines if _is_running_head(l, H)]
    lines = [l for l in lines if not _is_running_head(l, H)]
    lines.sort(key=lambda l: ((l["y0"] + l["y1"]) / 2, l["x0"]))
    # curved photo lines vary in height; don't split on that
    return group_lines(lines, size_tol=0.8), heads


def _ocr_lines(page, W, H):
    pix = page.get_pixmap(matrix=pymupdf.Matrix(OCR_ZOOM, OCR_ZOOM), colorspace=pymupdf.csRGB, alpha=False)
    img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
    result = _ocr()([np.ascontiguousarray(img)])
    lines = []
    for block in result.pages[0].blocks:
        for line in block.lines:
            words = [wd for wd in line.words if wd.value.strip() and wd.confidence >= 0.3]
            if not words:
                continue
            boxes = [_bounds(wd.geometry, W, H) for wd in words]
            heights = sorted(b[3] - b[1] for b in boxes)
            text = " ".join(wd.value for wd in words)
            lines.append(dict(text=text, x0=float(min(b[0] for b in boxes)), y0=float(min(b[1] for b in boxes)),
                              x1=float(max(b[2] for b in boxes)), y1=float(max(b[3] for b in boxes)),
                              size=float(round(heights[len(heights) // 2] * 0.8, 1)),
                              chars=len(text), bold_chars=0))
    return lines


ROMAN = {"i": 1, "v": 5, "x": 10, "l": 50, "c": 100}


def _roman_value(tok: str):
    t = tok.lower().replace("l", "i") if len(tok) > 1 else tok.lower()   # OCR reads 'i' as 'l': 'vil' = vii
    if not t or any(c not in "ivxc" for c in t) or len(t) > 7:
        return None
    total = 0
    for a, b in zip(t, t[1:] + " "):
        v = ROMAN[a]
        total += -v if b != " " and ROMAN.get(b, 0) > v else v
    return total if 0 < total < 60 else None


def _to_roman(n: int) -> str:
    out = ""
    for v, s in ((50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i")):
        while n >= v:
            out += s
            n -= v
    return out


def page_number_candidates(texts):
    """Numbers found in a page's running head / footer: [('arabic', 12), ('roman', 17)]."""
    out = []
    for t in texts:
        for tok in re.findall(r"[A-Za-z0-9]+", t):
            if tok.isdigit() and len(tok) <= 4:
                out.append(("arabic", int(tok)))
            else:
                v = _roman_value(tok)
                if v and (tok.islower() or len(tok) <= 4):
                    out.append(("roman", v))
    return out


def compute_page_labels(n_pages, cands, pdf_labels):
    """Printed page number for every PDF page. Uses the PDF's own labels when present, otherwise
    finds the offset between PDF page and printed number that most detected numbers agree on."""
    if sum(1 for l in pdf_labels if l) >= n_pages * 0.5:
        return [l or "" for l in pdf_labels]
    labels = [""] * n_pages
    for kind in ("arabic", "roman"):  # arabic first; roman only fills the front matter it leaves empty
        pts = [(p, v - p) for p, cs in cands.items() for k, v in cs if k == kind and 1 <= v <= n_pages + 60]
        support = Counter(o for _, o in pts)
        good = [(p, o) for p, o in pts if support[o] >= 2]
        if not good:
            continue
        first, last = min(p for p, _ in good), max(p for p, _ in good)
        for page in range(1, n_pages + 1):
            if labels[page - 1]:
                continue
            if kind == "roman" and page > last + 2:
                continue  # roman numbering only covers the front matter
            p0, off = min(good, key=lambda t: (abs(t[0] - page), -support[t[1]]))
            v = page + off
            if v >= 1 and (kind == "arabic" or page >= first - 3):
                labels[page - 1] = _to_roman(v) if kind == "roman" else str(v)
    return labels


def _is_running_head(line, page_h):
    """Book running heads ('HINDUS IN HINDU RASHTRA 12') and page numbers at the very top/bottom."""
    if not (line["y1"] < 0.11 * page_h or line["y0"] > 0.92 * page_h):
        return False
    t = line["text"].strip()
    letters = [c for c in t if c.isalpha()]
    if not letters or PAGENUM_RE.match(t):
        return len(t) <= 8
    return len(letters) >= 4 and sum(c.isupper() for c in letters) / len(letters) >= 0.8


# ---------------------------------------------------------------- figures

def page_figures(page, page_no, folder, fig_start, skip_xrefs):
    """Extract embedded images on a page as figures. Returns list of dicts with bbox."""
    figs = []
    area = page.rect.width * page.rect.height
    seen_rects = []
    for img in page.get_images(full=True):
        xref = img[0]
        if xref in skip_xrefs:
            continue
        try:
            rects = page.get_image_rects(xref)
        except Exception:
            continue
        for r in rects:
            r = r & page.rect
            if r.is_empty or r.width < MIN_FIG_PT or r.height < MIN_FIG_PT:
                continue
            if r.width * r.height > 0.85 * area:      # full-page image = scan / background
                continue
            if any(abs(r.x0 - s.x0) < 2 and abs(r.y0 - s.y0) < 2 for s in seen_rects):
                continue
            seen_rects.append(r)
            fid = fig_start + len(figs)
            pix = page.get_pixmap(clip=r, dpi=160)
            pix.save(folder / "figures" / f"{fid}.png")
            figs.append(dict(id=fid, page=page_no, x0=r.x0, y0=r.y0, x1=r.x1, y1=r.y1,
                             width=pix.width, height=pix.height, caption=""))
    return figs


def attach_captions(figs, paras):
    for f in figs:
        best, best_d = None, 1e9
        for p in paras:
            if p.get("used"):
                continue
            overlap = min(p["x1"], f["x1"]) - max(p["x0"], f["x0"])
            if overlap <= 0:
                continue
            below = p["y0"] - f["y1"]
            above = f["y0"] - p["y1"]
            is_cap = bool(CAPTION_RE.match(p["text"]))
            if -5 <= below <= 45:
                d = below
            elif is_cap and -5 <= above <= 30:
                d = above + 10
            else:
                continue
            if not is_cap and (len(p["text"]) > 300 or below > 25):
                continue
            if d < best_d:
                best, best_d = p, d
        if best is not None:
            f["caption"] = best["text"]
            best["used"] = True


# ---------------------------------------------------------------- pipeline

def _margin_key(s):
    """Running-header key: ignores numbers, spacing and punctuation (OCR often drops spaces)."""
    return re.sub(r"[^a-z#]", "", re.sub(r"\d+", "#", s.lower()))


def _norm(s):
    return re.sub(r"[^a-z0-9]+", "", s.lower())


def _set(book_id, **kw):
    cols = ", ".join(f"{k}=?" for k in kw)
    with db.db() as con:
        con.execute(f"UPDATE books SET {cols} WHERE id=?", (*kw.values(), book_id))


def process_book(book_id: str):
    folder = BOOKS / book_id
    (folder / "figures").mkdir(parents=True, exist_ok=True)
    for old in (folder / "figures").glob("*.png"):
        old.unlink()
    doc = pymupdf.open(folder / "source.pdf")
    n = len(doc)
    _set(book_id, status="processing", progress=0.0, message="Reading pages")

    # images used on many pages are decorations/logos
    xref_pages = Counter()
    for page in doc:
        for x in {img[0] for img in page.get_images(full=True)}:
            xref_pages[x] += 1
    skip_xrefs = {x for x, c in xref_pages.items() if c >= 3}

    cache_file = folder / "ocr_cache.json"
    ocr_cache = {}
    if cache_file.exists():
        try:
            data = json.loads(cache_file.read_text(encoding="utf-8"))
            if data.get("version") == OCR_CACHE_VERSION:
                ocr_cache = data.get("pages", {})
        except (ValueError, OSError):
            ocr_cache = {}

    pages, all_figs, ocr_count = [], [], 0
    num_cands, pdf_labels = {}, []
    for i, page in enumerate(doc):
        page_no = i + 1
        try:
            pdf_labels.append(page.get_label() or "")
        except Exception:
            pdf_labels.append("")
        raw = page.get_text("text")
        if len(re.sub(r"\s", "", raw)) >= 25:
            paras, is_ocr = pdf_paragraphs(page), False
            figs = page_figures(page, page_no, folder, len(all_figs), skip_xrefs)
            all_figs += figs
            h = page.rect.height
            num_cands[page_no] = page_number_candidates(
                [p["text"] for p in paras if (p["y0"] < 0.09 * h or p["y1"] > 0.91 * h) and len(p["text"]) < 80])
        else:
            (paras, heads), is_ocr, figs = ocr_paragraphs(page, ocr_cache), True, []
            num_cands[page_no] = page_number_candidates(heads)
            ocr_count += bool(paras)
            if i % 10 == 9:  # save progress so an interrupted run can resume quickly
                cache_file.write_text(json.dumps({"version": OCR_CACHE_VERSION, "pages": ocr_cache}), encoding="utf-8")
        for p in paras:
            p["page"], p["ocr"] = page_no, is_ocr
        pages.append(dict(paras=paras, figs=figs, h=page.rect.height))
        if i % 2 == 0 or i == n - 1:
            msg = f"{'OCR' if is_ocr else 'Reading'} page {page_no} of {n}"
            _set(book_id, progress=round(0.9 * (i + 1) / n, 3), message=msg)

    if ocr_cache:
        cache_file.write_text(json.dumps({"version": OCR_CACHE_VERSION, "pages": ocr_cache}), encoding="utf-8")
    page_labels = compute_page_labels(n, num_cands, pdf_labels)

    # text cleanup: OCR look-alikes, misspellings, glued words, footnote numbers, drop caps
    _set(book_id, progress=0.91, message="Cleaning up text")
    speller = BookSpeller([p["text"] for pg in pages for p in pg["paras"] if p["ocr"]]) if ocr_count else None
    for pg in pages:
        if any(p["ocr"] for p in pg["paras"]):
            pg["paras"] = fix_drop_caps(pg["paras"])
        keep = []
        for p in pg["paras"]:
            p["text"] = clean_ocr_text(p["text"], speller) if p["ocr"] else clean_pdf_text(p["text"])
            if p["ocr"] and len(p["text"]) <= 3 and not any(c.isalpha() for c in p["text"]):
                continue  # stray chapter/page numbers
            if p["text"]:
                keep.append(p)
        pg["paras"] = keep

    # body font size (separately for text-layer and OCR pages)
    body = {}
    for mode in (False, True):
        c = Counter()
        for pg in pages:
            for p in pg["paras"]:
                if p["ocr"] == mode:
                    c[round(p["size"] * 2) / 2] += len(p["text"])
        body[mode] = c.most_common(1)[0][0] if c else 10.0

    # running headers / footers
    margin = Counter()
    for pg in pages:
        seen = set()
        for p in pg["paras"]:
            if p["y0"] < 0.09 * pg["h"] or p["y1"] > 0.91 * pg["h"]:
                k = _margin_key(p["text"])
                if k not in seen:
                    margin[k] += 1
                    seen.add(k)
    for pg in pages:
        keep = []
        for p in pg["paras"]:
            in_margin = p["y0"] < 0.09 * pg["h"] or p["y1"] > 0.91 * pg["h"]
            if in_margin and len(p["text"]) < 150:
                k = _margin_key(p["text"])
                if PAGENUM_RE.match(p["text"]) or (margin[k] >= 3 and p["size"] <= body[p["ocr"]] * 1.15):
                    continue
            keep.append(p)
        pg["paras"] = keep

    # headings
    for pg in pages:
        for p in pg["paras"]:
            rel = p["size"] / (body[p["ocr"]] or 1)
            t = p["text"]
            is_ch = bool(CHAPTER_RE.match(t)) and len(t) <= 90
            kind, level = "p", 0
            if p["ocr"]:
                # photo/scan sizes are noisy: only clearly big, short lines become headings
                if rel >= 1.6 and len(t) <= 80 and p["nlines"] <= 2 and t[:1].isupper():
                    kind, level = "h", 1 if (rel >= 2.0 or is_ch) else 2
            elif rel >= 1.25 and len(t) <= 160 and p["nlines"] <= 4:
                kind, level = "h", 1 if (rel >= 1.6 or is_ch) else 2
            elif is_ch and (rel >= 1.1 or p["bold"]) and not t.endswith("."):
                kind, level = "h", 1
            elif p["bold"] and p["nlines"] == 1 and len(t) <= 80 and not t.endswith(TERMINAL) and rel >= 0.95:
                kind, level = "h", 2
            p["kind"], p["level"] = kind, level

    # captions + order items within page
    items = []
    for pg in pages:
        attach_captions(pg["figs"], pg["paras"])
        page_items = [p for p in pg["paras"] if not p.get("used")]
        for f in sorted(pg["figs"], key=lambda f: f["y0"]):
            fig_item = dict(kind="fig", level=0, text=f["caption"], page=f["page"], y0=f["y0"], fig=f)
            # place the figure before the first text block that starts below it (keeps text order intact)
            pos = next((i for i, it in enumerate(page_items) if it["kind"] != "fig" and it["y0"] > f["y0"]),
                       len(page_items))
            page_items.insert(pos, fig_item)
        items += page_items

    toc = [t for t in doc.get_toc(simple=True) if 1 <= t[2] <= n]
    items = _list_pages_as_images(items, toc, n)

    # join paragraphs split across blocks/pages
    merged = []
    last_p = None
    for it in items:
        if (it["kind"] == "p" and last_p is not None
                and not last_p["text"].rstrip("⁰¹²³⁴⁵⁶⁷⁸⁹").endswith(TERMINAL)
                and it["text"][:1].islower()):
            last_p["text"] = join_text(last_p["text"], it["text"])
            continue
        merged.append(it)
        if it["kind"] == "p":
            last_p = it
        elif it["kind"] in ("h", "page"):
            last_p = None
    items = _split_chapter_titles(merged, toc)
    # footnote numbers OCR left as plain numbers: raise them when they follow the book's 1, 2, 3… sequence
    notes = FootnoteSequencer()
    for it in items:
        if it["kind"] in ("p", "fig") and it["text"]:
            it["text"] = notes.apply(it["text"])
    if not items:
        raise ValueError("No readable text found in this PDF")
    for seq, it in enumerate(items):
        it["seq"] = seq

    chapters = detect_chapters(doc, items, n)
    meta = doc.metadata or {}
    doc.close()
    save_book(book_id, items, chapters, page_labels, clean(meta.get("author") or ""), ocr_count)


def save_book(book_id, items, chapters, page_labels, meta_author="", ocr_count=0, page_count=None):
    """Store processed blocks/chapters/figures (shared by the PDF and EPUB paths)."""
    _set(book_id, progress=0.95, message="Saving")
    with db.db() as con:
        # remember the text at the reading position, to find the same place after re-processing
        pos = con.execute("SELECT b.text FROM books k JOIN blocks b ON b.book_id=k.id AND b.seq=k.pos_seq"
                          " WHERE k.id=? AND k.pos_seq>0", (book_id,)).fetchone()
        for t in ("blocks", "chapters", "figures", "summaries"):
            con.execute(f"DELETE FROM {t} WHERE book_id=?", (book_id,))
        for ci, ch in enumerate(chapters):
            words = 0
            for it in items[ch["start"]:ch["end"] + 1]:
                it["chapter"] = ci
                words += len(it["text"].split())
            con.execute(
                "INSERT INTO chapters(book_id, idx, title, start_seq, end_seq, start_page, end_page, words)"
                " VALUES (?,?,?,?,?,?,?,?)",
                (book_id, ci, ch["title"], ch["start"], ch["end"], items[ch["start"]]["page"],
                 items[ch["end"]]["page"], words))
        con.executemany(
            "INSERT INTO blocks(book_id, seq, chapter_idx, page, kind, level, text, figure_id) VALUES (?,?,?,?,?,?,?,?)",
            [(book_id, it["seq"], it["chapter"], it["page"], it["kind"], it["level"], it["text"],
              it["fig"]["id"] if it["kind"] == "fig" else None) for it in items])
        con.executemany(
            "INSERT INTO figures(book_id, id, page, seq, chapter_idx, caption, width, height) VALUES (?,?,?,?,?,?,?,?)",
            [(book_id, it["fig"]["id"], it["page"], it["seq"], it["chapter"], it["text"],
              it["fig"]["width"], it["fig"]["height"]) for it in items if it["kind"] == "fig"])
        db.index_book(con, book_id)
        _reanchor_highlights(con, book_id)
        con.execute("DELETE FROM knowledge WHERE book_id=?", (book_id,))  # chapter numbers may have changed
        book = con.execute("SELECT title, author FROM books WHERE id=?", (book_id,)).fetchone()
        author = book["author"] or meta_author
        con.execute("UPDATE books SET status='ready', progress=1, message='', ocr_pages=?, author=?, page_labels=?"
                    " WHERE id=?", (ocr_count, author, json.dumps(page_labels), book_id))
        if page_count:
            con.execute("UPDATE books SET page_count=? WHERE id=?", (page_count, book_id))
        # the chapter split may have changed: keep the reading position on the same block
        new_seq = None
        if pos and pos["text"]:
            probe = pos["text"][:60]
            new_seq = next((it["seq"] for it in items if probe in it["text"]), None)
        if new_seq is not None:
            con.execute("UPDATE books SET pos_seq=? WHERE id=?", (new_seq, book_id))
        else:
            con.execute("UPDATE books SET pos_seq=MIN(pos_seq, ?) WHERE id=?", (len(items) - 1, book_id))
        con.execute("UPDATE books SET pos_page=COALESCE((SELECT page FROM blocks b WHERE b.book_id=books.id"
                    " AND b.seq=books.pos_seq), pos_page) WHERE id=?", (book_id,))
        con.execute("UPDATE books SET pos_chapter=COALESCE((SELECT idx FROM chapters c WHERE c.book_id=books.id"
                    " AND books.pos_seq BETWEEN c.start_seq AND c.end_seq), 0) WHERE id=?", (book_id,))


def _reanchor_highlights(con, book_id):
    """Re-processing can shift text slightly (cleanup fixes). Find each saved highlight's text again,
    in its own block or a nearby one, and update its position so it stays on the same words."""
    def norm(t):
        return re.sub(r"[\s⁰¹²³⁴⁵⁶⁷⁸⁹]+", " ", t).strip().lower()

    hls = con.execute('SELECT id, seq, text FROM highlights WHERE book_id=?', (book_id,)).fetchall()
    for h in hls:
        target = norm(h["text"])[:200]
        if not target:
            continue
        rows = con.execute("SELECT seq, text, chapter_idx, page FROM blocks WHERE book_id=? AND seq BETWEEN ? AND ? "
                           "ORDER BY ABS(seq - ?)", (book_id, h["seq"] - 5, h["seq"] + 5, h["seq"])).fetchall()
        for r in rows:
            # map positions in the normalised text back to the real text
            real, idx_map = r["text"], []
            buf = []
            for i, ch in enumerate(real):
                c = " " if (ch.isspace() or ch in "⁰¹²³⁴⁵⁶⁷⁸⁹") else ch.lower()
                if c == " " and buf and buf[-1] == " ":
                    continue
                buf.append(c)
                idx_map.append(i)
            joined = "".join(buf)
            pos = joined.find(target)
            if pos < 0:
                continue
            start = idx_map[pos]
            end = idx_map[min(pos + len(target) - 1, len(idx_map) - 1)] + 1
            con.execute('UPDATE highlights SET seq=?, start=?, "end"=?, text=?, chapter_idx=?, page=? WHERE id=?',
                        (r["seq"], start, end, real[start:end], r["chapter_idx"], r["page"], h["id"]))
            break


LIST_RE = re.compile(r"^((table of )?contents|index|notes( and references)?|references|bibliography|endnotes)$", re.I)
NUM_PREFIX_RE = re.compile(r"^\s*([0-9]+|[ivxlc]+)[.)\s]+", re.I)


def _list_pages_as_images(items, toc, n_pages):
    """Contents, notes and index pages are lists that read badly as text: show the original page instead.
    The page's text is kept (hidden) so search and chapter matching still work."""
    entries = sorted((pg, clean(NUM_PREFIX_RE.sub("", t))) for _, t, pg in toc)
    pages = set()
    for i, (pg, title) in enumerate(entries):
        if LIST_RE.match(title):
            end = entries[i + 1][0] - 1 if i + 1 < len(entries) else n_pages
            pages.update(range(pg, max(pg, end) + 1))
    if not pages:
        return items
    out, done = [], set()
    for it in items:
        if it["page"] not in pages:
            out.append(it)
        elif it["page"] not in done:
            done.add(it["page"])
            text = " ".join(x["text"] for x in items if x["page"] == it["page"] and x["kind"] != "fig")
            out.append(dict(kind="page", level=0, text=text, page=it["page"], y0=0))
    return out


def _restore_first_letter(word):
    """A chapter's big first letter is often lost: 'tate' -> 'State', 'ver' -> 'Ever'."""
    core = re.sub(r"[^A-Za-z]", "", word)
    if not core or not core[0].islower():
        return word
    best = max(("abcdefghijklmnopqrstuvwxyz"), key=lambda c: zf(c + core))
    if zf(best + core) >= 4.0 and zf(best + core) - zf(core) >= 1.5:
        return word.replace(core, (best + core).capitalize(), 1)
    return word


def _split_chapter_titles(items, toc):
    """OCR often glues a chapter title onto the first line of its text: split it into a heading."""
    by_page = {}
    for _, title, pg in toc:
        by_page.setdefault(pg, []).append(clean(NUM_PREFIX_RE.sub("", title)))
    out = []
    for it in items:
        split = False
        if it["kind"] == "p":
            text_key = _norm(it["text"])
            for title in by_page.get(it["page"], []):
                key = _norm(title)
                if len(key) >= 4 and text_key.startswith(key) and len(text_key) > len(key) + 15:
                    count, cut = 0, 0
                    for idx, ch in enumerate(it["text"]):
                        if ch.isalnum():
                            count += 1
                            if count == len(key):
                                cut = idx + 1
                                break
                    rest = it["text"][cut:].strip(" .:-—")
                    words = rest.split(" ", 1)
                    words[0] = _restore_first_letter(words[0])
                    out.append(dict(it, kind="h", level=1, text=it["text"][:cut].strip()))
                    out.append(dict(it, text=" ".join(words)))
                    split = True
                    break
        if not split:
            out.append(it)
    return out


def detect_chapters(doc, items, n_pages):
    starts = []  # (seq, title)

    toc = [t for t in doc.get_toc(simple=True) if t[2] >= 1]
    if toc:
        lv1 = [t for t in toc if t[0] == 1]
        max_lvl = 2 if len(lv1) < 4 else 1
        for lvl, title, pg in toc:
            if lvl > max_lvl:
                continue
            key = _norm(title)[:25]
            seq = None
            for it in items:
                if it["page"] == pg and key and key in _norm(it["text"]):
                    seq = it["seq"]
                    break
            if seq is None:
                seq = next((it["seq"] for it in items if it["page"] >= pg), None)
            if seq is not None:
                starts.append((seq, clean(title)))

    if len(starts) < 2:
        starts = [(it["seq"], it["text"]) for it in items if it["kind"] == "h" and it["level"] == 1]
        if len(starts) > max(40, n_pages / 2):
            starts = [s for s in starts if CHAPTER_RE.match(s[1])]
        # "Chapter 3" immediately followed by its title heading -> one chapter
        combined = []
        for seq, title in starts:
            if combined and seq - combined[-1][0] == 1 and len(combined[-1][1]) < 25:
                combined[-1] = (combined[-1][0], f"{combined[-1][1]}: {title}")
            else:
                combined.append((seq, title))
        starts = combined

    if len(starts) < 2:
        starts = []
        step = 12
        for a in range(1, n_pages + 1, step):
            b = min(a + step - 1, n_pages)
            seq = next((it["seq"] for it in items if it["page"] >= a), None)
            if seq is not None and (not starts or seq != starts[-1][0]):
                starts.append((seq, f"Pages {a}–{b}"))

    # merge duplicates at the same position, sort
    by_seq = {}
    for seq, title in sorted(starts, key=lambda s: s[0]):
        title = title[:120] or "Untitled"
        if seq not in by_seq:
            by_seq[seq] = title
        elif title not in by_seq[seq]:
            by_seq[seq] = f"{by_seq[seq]} — {title}"
    starts = sorted(by_seq.items())

    if starts[0][0] > 0:
        front_words = sum(len(it["text"].split()) for it in items[:starts[0][0]])
        if front_words > 40:
            starts.insert(0, (0, "Front matter"))
        else:
            starts[0] = (0, starts[0][1])

    chapters = []
    for i, (seq, title) in enumerate(starts):
        end = starts[i + 1][0] - 1 if i + 1 < len(starts) else len(items) - 1
        if end >= seq:
            chapters.append(dict(start=seq, end=end, title=title))
    return chapters


# ---------------------------------------------------------------- page renders

def source_path(book_id: str):
    """The uploaded book file: source.pdf or source.epub."""
    epub = BOOKS / book_id / "source.epub"
    return epub if epub.exists() else BOOKS / book_id / "source.pdf"


def render_page(book_id: str, page_no: int, width: int):
    if source_path(book_id).suffix == ".epub":
        return _render_epub_scan(book_id, page_no, width)
    width = max(300, min(2400, int(round(width / 100.0)) * 100))
    folder = BOOKS / book_id / "pages"
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / f"{page_no}_{width}.jpg"
    if not out.exists():
        with pymupdf.open(BOOKS / book_id / "source.pdf") as doc:
            if not 1 <= page_no <= len(doc):
                raise IndexError(page_no)
            page = doc[page_no - 1]
            z = width / page.rect.width
            page.get_pixmap(matrix=pymupdf.Matrix(z, z)).save(out, jpg_quality=82)
    return out


def _render_epub_scan(book_id: str, page_no: int, width: int):
    """Scanned-book EPUBs (Internet Archive) carry a scan of every page: serve those as the original pages."""
    imgs_file = BOOKS / book_id / "page_images.json"
    if not imgs_file.exists():
        raise FileNotFoundError("This EPUB has no original page images")
    href = json.loads(imgs_file.read_text(encoding="utf-8")).get(str(page_no))
    if not href:
        raise IndexError(page_no)
    width = max(300, min(2400, int(round(width / 100.0)) * 100))
    out = BOOKS / book_id / "pages" / f"{page_no}_{width}.jpg"
    if not out.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
        import zipfile
        from posixpath import dirname, join, normpath
        with zipfile.ZipFile(source_path(book_id)) as z:
            spine_dir = next((dirname(n) for n in z.namelist() if n.endswith("content.opf")), "")
            name = normpath(join(spine_dir, href)) if spine_dir else href
            pix = pymupdf.Pixmap(z.read(name))
        if pix.alpha:
            pix = pymupdf.Pixmap(pix, 0)
        if pix.width > width:
            pix = pymupdf.Pixmap(pix, width, int(pix.height * width / pix.width))
        pix.save(out, jpg_quality=82)
    return out


def has_original_pages(book_id: str) -> bool:
    return source_path(book_id).suffix != ".epub" or (BOOKS / book_id / "page_images.json").exists()


def render_cover(book_id: str):
    out = BOOKS / book_id / "cover.jpg"
    if source_path(book_id).suffix == ".epub":
        from .epub import extract_cover
        if extract_cover(book_id):
            return out
    with pymupdf.open(source_path(book_id)) as doc:
        page = doc[0]
        z = 360 / page.rect.width
        page.get_pixmap(matrix=pymupdf.Matrix(z, z)).save(out, jpg_quality=85)
    return out


# ---------------------------------------------------------------- worker

_queue: "queue.Queue[str]" = queue.Queue()


def enqueue(book_id: str):
    _set(book_id, status="queued", progress=0.0, message="Waiting to start")
    _queue.put(book_id)


def _worker():
    while True:
        book_id = _queue.get()
        try:
            if (BOOKS / book_id / "source.epub").exists() or (BOOKS / book_id / "source.pdf").exists():
                if (BOOKS / book_id / "source.epub").exists():
                    from .epub import process_epub
                    process_epub(book_id)
                else:
                    process_book(book_id)
                # first time only: real title/author from the pages + cover from the web
                with db.db() as con:
                    row = con.execute("SELECT cover_source, title_source FROM books WHERE id=?", (book_id,)).fetchone()
                if row and row["cover_source"] is None and row["title_source"] != "user":
                    _set(book_id, message="Finding title and cover")
                    from .identify import identify_sync
                    identify_sync(book_id)
                    _set(book_id, message="")
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            try:
                _set(book_id, status="error", message=str(e)[:300])
            except Exception:
                pass


def start_worker():
    threading.Thread(target=_worker, daemon=True, name="ingest").start()
    with db.db() as con:
        pending = [r["id"] for r in con.execute("SELECT id FROM books WHERE status IN ('queued','processing')")]
    for bid in pending:
        enqueue(bid)
