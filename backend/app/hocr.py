"""Scanned books packed as EPUB by the Internet Archive ("hocr-to-epub").

Each spine file is one printed page: a single <p> holding the OCR text of the whole page (running header at the
start, printed page number at the end) plus an <img> of the page scan. This module turns that into proper blocks:

- printed page numbers become the page labels, and the scans power the "Original" page view
- running headers ("Pakistan", "Hindu Alternative to Pakistan") are removed
- PART / CHAPTER / APPENDIX / PREFACE … headings at the top of a page become headings and chapter starts
  (OCR'd numerals like "CHAPTER n" are read as II)
- text running across pages is rejoined; page-long blobs are split into paragraphs at sentence ends
- the usual OCR cleanup (look-alike letters, book-vocabulary spelling) is applied
"""
import json
import re
from collections import Counter
from difflib import SequenceMatcher

from .cleanup import BookSpeller, clean_ocr_text, zf
from .config import BOOKS

PAGE_RE = re.compile(r"(?:^|/)page_(\d+)\.x?html$")
SENT_END = re.compile(r"[.!?][\"”’')\]]*$")
STOP = {"the", "a", "an", "and", "of", "in", "to", "it", "is", "this", "that", "but", "for", "on", "as", "by", "with",
        "be", "he", "they", "we", "i", "if", "there", "which", "what", "his", "their", "was", "not", "at", "or"}
HEAD_RE = re.compile(r"^(P ?A ?R ?T ?S?|C ?H ?A ?P ?T ?E ?R|A ?P ?P ?E ?N ?D ?I ?X)\s*[.:—-]?\s*([IVXLCHnmlI1-9][IVXLCHnmlI0-9]{0,6}(?:\s*[-–]\s*[A-Z])?)\b\.?\s*", re.S)
SOLO_RE = re.compile(r"^(PREFACE(?: TO THE [A-Z]+ EDITION)?|INTRODUCTION|PROLOGUE|EPILOGUE|CONCLUSION|FOREWORD|INDEX|APPENDICES)\b\.?\s*")
ROMAN_FIX = {"n": "II", "m": "III", "HI": "III", "IH": "III", "ll": "II", "lI": "II", "Il": "II", "l": "I", "1": "I",
             "IIl": "III", "Vl": "VI", "Xl": "XI", "XH": "XII", "Xn": "XII", "XHI": "XIII", "VH": "VII", "VHI": "VIII"}
WORDS_PER_PARA = 150
HEADING_WORDS = {"chapter", "part", "appendix", "preface", "introduction", "prologue", "epilogue", "conclusion",
                 "foreword", "index", "appendices", "contents"}


def is_hocr(ep) -> bool:
    pages = sum(1 for h in ep.spine if PAGE_RE.search(h))
    if pages < max(5, len(ep.spine) // 2):
        return False
    for h in ep.spine[:3]:
        raw = (ep.read(h) or b"")[:4000].decode("utf-8", "replace")
        if "Internet Archive" in raw or "hocr" in raw.lower() or "optical character recognition" in raw:
            return True
    return False


def _text_and_img(raw: str):
    body = raw[raw.find("<body"):]
    img = re.search(r'<img[^>]+src="([^"]+)"', body)
    t = re.sub(r"<[^>]+>", " ", body)
    t = (t.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"')
         .replace("&#39;", "'").replace("­", ""))
    return re.sub(r"\s+", " ", t).strip(), (img.group(1) if img else None)


def _norm_words(t: str, n: int):
    return re.findall(r"[a-z]+", t.lower())[:n]


def _strip_header(text: str, headers):
    """Remove a running header (fuzzy: OCR garbles it as 'Paldstan', '. Pakistan', '• Pakistan')."""
    lead = re.match(r"^[^A-Za-z0-9“\"‘']*", text).end()
    body = text[lead:]
    words = body.split(" ")
    for h in headers:  # longest first
        k = len(h)
        cand = " ".join(re.sub(r"[^a-z]", "", w.lower()) for w in words[:k])
        if SequenceMatcher(None, cand, " ".join(h)).ratio() >= 0.84:
            return " ".join(words[k:]).lstrip(" .,:;•-"), " ".join(words[:k])
    # sometimes the OCR puts the header at the bottom of the page instead (multi-word headers only:
    # a lone "Pakistan" at the end of a page is usually the end of a sentence)
    words = text.rstrip(" .,:;•-").split(" ")
    for h in headers:
        k = len(h)
        if k < 2 or len(words) <= k:
            continue
        cand = " ".join(re.sub(r"[^a-z]", "", w.lower()) for w in words[-k:])
        if SequenceMatcher(None, cand, " ".join(h)).ratio() >= 0.88:
            return " ".join(words[:-k]), " ".join(words[-k:])
    return text, ""


def _title_case(t: str) -> str:
    small = {"a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "of", "on", "or", "the", "to", "with"}
    words = t.lower().split()
    return " ".join(w if (i and w in small) else w[:1].upper() + w[1:] for i, w in enumerate(words))


def _roman(num: str) -> str:
    """OCR'd Roman numerals: 'n' -> II, 'm' -> III, 'HI' -> III, 'XVm' -> XVIII, 'Vl' -> VI."""
    if num in ROMAN_FIX:
        return ROMAN_FIX[num]
    if re.fullmatch(r"[IVXLCHnmlI1]+(?:[-–][A-Z])?", num) and not num.isdigit():
        return num.replace("m", "III").replace("n", "II").replace("H", "II").replace("l", "I").replace("1", "I")
    return num


def _heading_at_start(text: str):
    """'CHAPTER VI PAKISTAN AND COMMUNAL PEACE Does …' -> ('Chapter VI: Pakistan and Communal Peace', kind, rest)."""
    m = HEAD_RE.match(text)
    if m:
        kind, num = re.sub(r"\s+", "", m.group(1)).rstrip("S"), re.sub(r"\s+", "", m.group(2))
        num = _roman(num)
        rest = text[m.end():]
    else:
        m = SOLO_RE.match(text)
        if not m:
            return None
        return _title_case(m.group(1)), "SOLO", text[m.end():]
    # title = following ALL-CAPS words (stop at the first word with lower-case letters, or a lone section numeral)
    toks, title = rest.split(" "), []
    for tok in toks:
        core = re.sub(r"[^A-Za-z]", "", tok)
        if not core:
            if tok in ("?", "—", "-", "&") and title:
                title.append(tok)
                continue
            if re.fullmatch(r"[.,:;•]+", tok):
                continue
            break
        if core != core.upper() or (len(core) == 1 and core not in "A" and title):
            break
        if len(core) == 1 and not title and core == "I":  # "I" right after the number = section I, no title
            break
        title.append(tok)
    used = len(" ".join(title))
    body = rest[used:].lstrip(" .")
    name = {"PART": "Part", "CHAPTER": "Chapter", "APPENDIX": "Appendix"}[kind] + f" {num}"
    tt = _title_case(" ".join(title).rstrip(" .,:—-")) if title else ""
    tt = re.sub(r"\s*\.\s*\?$", "?", re.sub(r"\s+\?", "?", tt))
    return (f"{name}: {tt}" if tt else name), kind, body


def _fix_title(title: str, vocab) -> str:
    """OCR'd heading words ('Paihstan') -> the book's frequent word they resemble ('Pakistan')."""
    out = []
    for w in title.split(" "):
        core = re.sub(r"[^A-Za-z]", "", w)
        low = core.lower()
        if len(core) >= 5 and low not in vocab and zf(low) < 1.5:  # only words that aren't real English
            best = max(vocab, key=lambda v: SequenceMatcher(None, low, v).ratio(), default=None)
            if best and best[0] == low[0] and SequenceMatcher(None, low, best).ratio() >= 0.75:
                w = w.replace(core, best.capitalize() if core[0].isupper() else best)
        out.append(w)
    return re.sub(r"\bi(\d{3})\b", r"1\1", " ".join(out))


def _paragraphs(text: str):
    """Split a page's OCR text into readable paragraphs at sentence ends (~150 words each)."""
    sents = re.split(r"(?<=[.!?\"”’')\]])\s+(?=[“\"‘'(A-Z0-9])", text)
    out, cur, n = [], [], 0
    for s in sents:
        cur.append(s)
        n += len(s.split())
        if n >= WORDS_PER_PARA:
            out.append(" ".join(cur))
            cur, n = [], 0
    if cur:
        out.append(" ".join(cur))
    return [p for p in out if p.strip()]


def build(ep, book_id: str, progress=None):
    """Returns (items, labels, starts, page_images)."""
    pages = []
    for i, href in enumerate(ep.spine):
        if not PAGE_RE.search(href):
            continue
        raw = (ep.read(href) or b"").decode("utf-8", "replace")
        text, img = _text_and_img(raw)
        pages.append(dict(href=href, text=text, img=img))
        if progress and i % 25 == 0:
            progress(0.5 * i / len(ep.spine), f"Reading page {i} of {len(ep.spine)}")
    # skip the Internet Archive notice page(s)
    pages = [p for p in pages if "produced in EPUB format by the Internet Archive" not in p["text"]]

    # Internet Archive's own warning for badly scanned pages ("…estimated to be only 19.52% accurate")
    for p in pages:
        acc = re.match(r"^The text on this page is estimated to be only ([\d.]+)% accurate\s*", p["text"])
        p["acc"] = float(acc.group(1)) if acc else 100.0
        if acc:
            p["text"] = p["text"][acc.end():]
    # printed page number at the end of the page text
    for p in pages:
        m = re.search(r"\s(\d{1,3}|[ivxlc]{1,7})\s*[.,]?\s*$", p["text"])
        p["label"] = m.group(1) if m else ""
        if m:
            p["text"] = p["text"][:m.start()].rstrip()

    # running headers: leading word sequences that repeat on many pages
    counts = Counter()
    for p in pages:
        lead = re.sub(r"^[^A-Za-z]*", "", p["text"])
        ws = _norm_words(lead, 6)
        for k in range(1, len(ws) + 1):
            counts[tuple(ws[:k])] += 1
    # multi-word headers the OCR sometimes placed at the bottom of the page count too
    tail_counts = Counter()
    for p in pages:
        ws = re.findall(r"[a-z]+", p["text"].lower())[-6:]
        for k in range(2, len(ws) + 1):
            tail_counts[tuple(ws[-k:])] += 1
    for h, c in tail_counts.items():
        if counts.get(h):
            counts[h] += c
    headers = [h for h, c in counts.items() if c >= 4 and not all(w in STOP for w in h)
               and not (len(h) == 1 and len(h[0]) < 4) and h[0] not in HEADING_WORDS]
    # keep only maximal headers (drop 'hindu alternative' when 'hindu alternative to pakistan' is as common)
    headers = [h for h in headers if not any(len(o) > len(h) and o[:len(h)] == h and counts[o] >= 0.8 * counts[h]
                                             for o in headers)]
    headers.sort(key=len, reverse=True)

    texts = []
    for p in pages:
        p["text"], _ = _strip_header(p["text"], headers)
        texts.append(p["text"])
    speller = BookSpeller(texts)
    vocab = [w for w, c in speller.count.most_common(3000) if c >= 15 and len(w) >= 5]

    items, labels, starts, images = [], [], [], {}
    appendix_open = False
    solo_seen = set()
    last_para = None
    for n, p in enumerate(pages, start=1):
        labels.append(p["label"])
        if p["img"]:
            images[str(n)] = p["img"]
        text = p["text"]
        unreadable = p["acc"] < 50
        text = clean_ocr_text(text, speller) if text else ""
        text = re.sub(r"^Appendices\s+(?=A ?P ?P ?E ?N ?D ?I ?X)", "", text, flags=re.I)
        head = _heading_at_start(text) if text else None
        if head and head[1] != "SOLO":
            head = (_fix_title(head[0], vocab), head[1], head[2])
        if unreadable:  # tables and maps the OCR could not read
            head = (head[0], head[1], "") if head else None
            text = ""
            note = dict(kind="p", level=0, page=n,
                        text=f"[Page {p['label'] or n}: a table or map the scan's OCR could not read. "
                             "Use “Original” to see the scanned page.]")
        if head and head[1] == "SOLO":
            if head[0] in solo_seen:  # e.g. "INDEX" atop every index page
                head = (None, "SEEN", head[2])
            solo_seen.add(head[0])
        if head and head[1] == "SEEN":
            text = head[2]
            head = None
        if head:
            title, kind, text = head
            if kind == "APPENDIX":
                if not appendix_open:
                    starts.append((len(items), "Appendices"))
                    appendix_open = True
                items.append(dict(kind="h", level=2, text=title, page=n))
            else:
                appendix_open = False
                starts.append((len(items), title))
                items.append(dict(kind="h", level=1, text=title, page=n))
            last_para = None
        if unreadable:
            items.append(note)
            last_para = None
            continue
        if not text:
            continue
        # continue a sentence cut off at the bottom of the previous page
        if last_para is not None and not SENT_END.search(last_para["text"]):
            m = re.search(r"^.*?[.!?][\"”’')\]]?(?=\s|$)", text)
            cut = m.end() if m and len(m.group(0).split()) < 300 else 0
            if cut:
                last_para["text"] += " " + text[:cut].strip()
                text = text[cut:].strip()
            elif len(text.split()) < 80:
                last_para["text"] += " " + text
                text = ""
        for para in _paragraphs(text):
            prev = items[-1] if items else None
            if (para[:1].islower() and prev is not None and prev["kind"] == "p"
                    and not prev["text"].startswith("[Page ")):
                prev["text"] += " " + para  # continues the previous paragraph (cut by a footnote or page break)
                last_para = prev
                continue
            it = dict(kind="p", level=0, text=para, page=n)
            items.append(it)
            last_para = it
        if progress and n % 25 == 0:
            progress(0.5 + 0.35 * n / len(pages), f"Cleaning page {n} of {len(pages)}")


    (BOOKS / book_id / "page_images.json").write_text(json.dumps(images), encoding="utf-8")
    return items, labels, starts
