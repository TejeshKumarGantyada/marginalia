"""EPUB -> structured digital book (same blocks/chapters/figures as the PDF path, no OCR needed).

An EPUB is a zip of XHTML files. We read them in reading order (the OPF 'spine'), turn headings,
paragraphs, list items and images into blocks, use the book's own table of contents for chapters,
and keep footnote references as raised numbers. Printed page numbers are used when the EPUB has
page-break markers (many publisher EPUBs do); otherwise the text is split into ~300-word pages.
"""
import json
import posixpath
import re
import unicodedata
import zipfile
from html.parser import HTMLParser
from urllib.parse import unquote, urldefrag
from xml.etree import ElementTree as ET

import pymupdf

from . import db, hocr
from .config import BOOKS
from .ingest import CHAPTER_RE, _set, clean, detect_chapters, save_book

WORDS_PER_PAGE = 300
MIN_FIG_PX = 80
SUP = str.maketrans("0123456789", "⁰¹²³⁴⁵⁶⁷⁸⁹")
BLOCK_TAGS = {"p", "div", "li", "blockquote", "pre", "tr", "dd", "dt", "section", "article", "aside",
              "header", "footer", "figure", "figcaption", "table", "ul", "ol", "dl", "nav", "body",
              "h1", "h2", "h3", "h4", "h5", "h6", "hr", "main", "caption"}
SKIP_TAGS = {"script", "style", "head", "title", "svg:title", "math"}
VOID_TAGS = {"br", "img", "hr", "meta", "link", "input", "col", "area", "wbr", "source", "image", "basefont"}
BOLD_STYLE = re.compile(r"font-weight\s*:\s*(bold|bolder|[6-9]00)", re.I)
SMALL_WORDS = {"a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to",
               "vs", "with"}


def title_case(t: str) -> str:
    """'OUR PICTURE OF THE UNIVERSE' -> 'Our Picture of the Universe' (only for all-caps text)."""
    if any(c.islower() for c in t):
        return t
    words = t.lower().split()
    return " ".join(w if (i and w in SMALL_WORDS) else w[:1].upper() + w[1:] for i, w in enumerate(words))


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


class EpubBook:
    """Minimal EPUB 2/3 reader: metadata, spine, table of contents, files."""

    def __init__(self, path):
        self.z = zipfile.ZipFile(path)
        names = set(self.z.namelist())
        container = ET.fromstring(self.z.read("META-INF/container.xml"))
        opf_path = next(e.get("full-path") for e in container.iter() if _local(e.tag) == "rootfile")
        self.base = posixpath.dirname(opf_path)
        opf = ET.fromstring(self.z.read(opf_path))
        self.meta, self.manifest, self.spine = {}, {}, []
        cover_id = None
        for e in opf.iter():
            t = _local(e.tag)
            if t in ("title", "creator", "language", "publisher", "date", "description") and e.text:
                self.meta.setdefault(t, []).append(e.text.strip())
            elif t == "meta" and e.get("name") == "cover":
                cover_id = e.get("content")
            elif t == "item":
                href = self.resolve(self.base, e.get("href", ""))
                self.manifest[e.get("id")] = dict(href=href, type=e.get("media-type", ""),
                                                  props=e.get("properties", ""))
            elif t == "itemref" and e.get("linear", "yes") != "no":
                self.spine.append(e.get("idref"))
        self.spine = [self.manifest[i]["href"] for i in self.spine if i in self.manifest]
        self.spine = [h for h in self.spine if h in names]
        self.cover_href = None
        for it in self.manifest.values():
            if "cover-image" in it["props"]:
                self.cover_href = it["href"]
        if not self.cover_href and cover_id in self.manifest:
            self.cover_href = self.manifest[cover_id]["href"]
        self.nav = next((it["href"] for it in self.manifest.values() if "nav" in it["props"].split()), None)
        # CSS classes that make text bold (calibre-style books mark headings this way instead of <h1>)
        self.bold_classes = set()
        for it in self.manifest.values():
            if it["type"] == "text/css" and (css := self.read(it["href"])):
                for sel, body in re.findall(r"([^{}]+)\{([^}]*)\}", css.decode("utf-8", "replace")):
                    if BOLD_STYLE.search(body):
                        self.bold_classes.update(re.findall(r"\.([\w-]+)", sel))
        self.ncx = next((it["href"] for it in self.manifest.values() if it["type"] == "application/x-dtbncx+xml"), None)

    @staticmethod
    def resolve(base_dir: str, href: str) -> str:
        return posixpath.normpath(posixpath.join(base_dir, unquote(href))).lstrip("/")

    def read(self, href: str) -> bytes | None:
        try:
            return self.z.read(href)
        except KeyError:
            return None

    def toc(self):
        """[(level, title, href_with_fragment)] from the EPUB3 nav or the EPUB2 NCX."""
        out = []
        if self.nav and (raw := self.read(self.nav)):
            p = _NavParser(posixpath.dirname(self.nav))
            p.feed(raw.decode("utf-8", "replace"))
            out = p.entries
        if not out and self.ncx and (raw := self.read(self.ncx)):
            root = ET.fromstring(raw)
            base = posixpath.dirname(self.ncx)

            def walk(node, level):
                for np_ in node:
                    if _local(np_.tag) != "navpoint":
                        continue
                    label = " ".join(t.strip() for e in np_.iter() if _local(e.tag) == "text" and e.text
                                     for t in [e.text])
                    content = next((e.get("src") for e in np_ if _local(e.tag) == "content"), None)
                    if content:
                        out.append((level, clean(label), self.resolve(base, content)))
                    walk(np_, level + 1)

            nav_map = next((e for e in root.iter() if _local(e.tag) == "navmap"), None)
            if nav_map is not None:
                walk(nav_map, 1)
        return out

    @property
    def title(self):
        return clean((self.meta.get("title") or [""])[0])

    @property
    def author(self):
        return clean(", ".join(self.meta.get("creator") or []))


class _NavParser(HTMLParser):
    """Reads <nav epub:type="toc"><ol><li><a href>… into (level, title, href)."""

    def __init__(self, base):
        super().__init__(convert_charrefs=True)
        self.base, self.entries = base, []
        self.in_toc, self.toc_depth, self.depth, self.ol = False, 0, 0, 0
        self.href, self.buf = None, []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self.depth += 1
        if tag == "nav" and not self.in_toc and ("toc" in (a.get("epub:type") or "") or a.get("role") == "doc-toc"
                                                 or not self.entries):
            self.in_toc, self.toc_depth = True, self.depth
        if not self.in_toc:
            return
        if tag == "ol":
            self.ol += 1
        elif tag == "a" and a.get("href"):
            self.href, self.buf = a["href"], []

    def handle_endtag(self, tag):
        if self.in_toc:
            if tag == "a" and self.href is not None:
                if not self.href.startswith(("http:", "https:", "mailto:")):
                    self.entries.append((max(1, self.ol), clean("".join(self.buf)),
                                         EpubBook.resolve(self.base, self.href)))
                self.href = None
            elif tag == "ol":
                self.ol -= 1
            elif tag == "nav" and self.depth == self.toc_depth:
                self.in_toc = False
        self.depth -= 1

    def handle_data(self, data):
        if self.href is not None:
            self.buf.append(data)


class _ChapterParser(HTMLParser):
    """One XHTML file -> blocks. Records element ids so table-of-contents links can be located."""

    def __init__(self, href, out):
        super().__init__(convert_charrefs=True)
        self.href, self.out = href, out          # out: shared state across files
        self.buf, self.kind, self.level = [], "p", 0
        self.skip = 0
        self.sup = []          # open <sup>/<a epub:type="noteref"> tags
        self.in_caption = 0
        self.prefix = ""
        self.list_stack = []
        self.depth, self.bold = 0, []   # element depth; depths of open bold elements
        self.bold_chars = 0
        self.bold_classes = out["epub"].bold_classes if out.get("epub") else set()
        self.out["anchors"].setdefault(href, len(self.out["items"]))

    # -- helpers
    def flush(self):
        # (text was NFKC-normalised as it came in; doing it here would flatten the raised footnote digits)
        text = re.sub(r"\s+", " ", "".join(self.buf).replace("­", "")).strip()
        self.buf = []
        bold_chars, self.bold_chars = self.bold_chars, 0
        if text and any(c.isalnum() for c in text):
            text = self.prefix + text
            last = self.out["items"][-1] if self.out["items"] else None
            if self.in_caption and last and last["kind"] == "fig" and not last.get("captioned"):
                last["text"], last["captioned"] = text, True  # <figcaption> beats the image's alt text
            else:
                kind, level = self.kind, self.level
                if kind == "h" and len(text) > 200:
                    kind = "p"
                alnum = sum(c.isalnum() for c in text)
                if (kind == "p" and not self.prefix and len(text) <= 100 and bold_chars >= 0.9 * alnum
                        and not text.endswith((".", ",", ";", ":")) and not self.in_caption):
                    kind, level = "h", 2  # a short, all-bold paragraph is a heading
                self.out["items"].append(dict(kind=kind, level=level if kind == "h" else 0, text=text,
                                              page=self.out["page"]))
                self.out["page_has_items"] = True
                self.out["words"] += len(text.split())
        self.prefix = ""

    def _pagebreak(self, a):
        typ = (a.get("epub:type") or "") + " " + (a.get("role") or "")
        if "pagebreak" not in typ:
            return False
        label = a.get("title") or a.get("aria-label") or ""
        if not label:
            m = re.search(r"(\d+|[ivxlcdm]+)$", a.get("id") or "", re.I)
            label = m.group(1) if m else ""
        label = re.sub(r"^(page|p\.)\s*", "", label.strip(), flags=re.I)
        self.flush()
        st = self.out
        st["has_pagebreaks"] = True
        # text before the first marker (title page etc.) joins the first printed page
        if st["page_has_items"] and not (st["page"] == 1 and st["labels"][0] == ""):
            st["page"] += 1
            st["labels"].append(label)
            st["page_has_items"] = False
        else:
            st["labels"][st["page"] - 1] = label
        return True

    # -- parser callbacks
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        tag = tag.lower()
        if self.skip or tag in SKIP_TAGS:
            if tag not in VOID_TAGS:
                self.skip += 1
            return
        if tag not in VOID_TAGS:
            self.depth += 1
            if (tag in ("b", "strong") or BOLD_STYLE.search(a.get("style") or "")
                    or set((a.get("class") or "").split()) & (self.bold_classes | {"bold"})):
                self.bold.append(self.depth)
        if a.get("id"):
            # the id points at the block about to be written (current buffer or next)
            self.out["anchors"][f"{self.href}#{a['id']}"] = len(self.out["items"])
        if self._pagebreak(a):
            if tag not in ("br", "hr", "img"):
                self.skip += 1  # the marker's own text ("12") is not book text
            return
        typ = (a.get("epub:type") or "") + " " + (a.get("role") or "")
        if tag in BLOCK_TAGS:
            self.flush()
            if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
                self.kind, self.level = "h", 1 if tag in ("h1", "h2") else 2
            elif tag in ("ul", "ol"):
                self.list_stack.append([tag, 0])
            elif tag == "li":
                if self.list_stack:
                    self.list_stack[-1][1] += 1
                    self.prefix = f"{self.list_stack[-1][1]}. " if self.list_stack[-1][0] == "ol" else "• "
                else:
                    self.prefix = "• "
            elif tag == "figcaption" or tag == "caption":
                self.in_caption += 1
        if tag == "br":
            self.buf.append(" ")
        elif tag == "sup" or "noteref" in typ:
            self.sup.append(tag)
        elif tag in ("img", "image"):
            src = a.get("src") or a.get("xlink:href") or a.get("href")
            if src and not src.startswith("data:"):
                self.flush()
                self._figure(src, a.get("alt") or "")

    def handle_endtag(self, tag):
        tag = tag.lower()
        if self.skip:
            if tag not in VOID_TAGS:
                self.skip -= 1
            return
        if tag not in VOID_TAGS:
            while self.bold and self.bold[-1] >= self.depth:
                self.bold.pop()
            self.depth = max(0, self.depth - 1)
        if self.sup and self.sup[-1] == tag:
            self.sup.pop()
        if tag in ("td", "th"):
            self.buf.append("  ")
        elif tag in BLOCK_TAGS:
            self.flush()
            if tag.startswith("h") and len(tag) == 2:
                self.kind, self.level = "p", 0
            elif tag in ("ul", "ol") and self.list_stack:
                self.list_stack.pop()
            elif tag in ("figcaption", "caption") and self.in_caption:
                self.in_caption -= 1

    def handle_data(self, data):
        if self.skip:
            return
        if self.sup:
            d = data.strip()
            if re.fullmatch(r"\[?\d{1,3}\]?", d):
                self.buf.append(re.sub(r"[\[\]]", "", d).translate(SUP))
                return
            if not d:
                return
        if self.bold:
            self.bold_chars += sum(c.isalnum() for c in data)
        self.buf.append(unicodedata.normalize("NFKC", data))

    def _figure(self, src, alt):
        st = self.out
        href = EpubBook.resolve(posixpath.dirname(self.href), src)
        raw = st["epub"].read(href)
        if not raw or href in st["seen_imgs"]:
            return
        st["seen_imgs"].add(href)
        try:
            if href.lower().endswith(".svg"):
                with pymupdf.open(stream=raw, filetype="svg") as d:
                    pix = d[0].get_pixmap(matrix=pymupdf.Matrix(2, 2))
            else:
                pix = _rgb(pymupdf.Pixmap(raw), keep_alpha=True)
        except Exception:
            return
        if pix.width < MIN_FIG_PX or pix.height < MIN_FIG_PX:
            return
        fid = len(st["figs"]) + 1
        pix.save(BOOKS / st["book_id"] / "figures" / f"{fid}.png")
        st["figs"].append(fid)
        caption = "" if re.fullmatch(r"(image|img|figure|fig|cover|picture)?[\s\d_.-]*", alt, re.I) else clean(alt)
        st["items"].append(dict(kind="fig", level=0, text=caption, page=st["page"],
                                fig=dict(id=fid, width=pix.width, height=pix.height)))
        st["page_has_items"] = True


def _rgb(pix, keep_alpha=False):
    """CMYK/grey+alpha images -> plain RGB(A) that PNG/JPEG can store."""
    if pix.alpha and not keep_alpha:
        pix = pymupdf.Pixmap(pix, 0)
    if pix.colorspace and pix.colorspace.n > 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    return pix


def _drm_protected(ep) -> bool:
    """Font obfuscation is fine; encrypted chapter files mean DRM."""
    raw = ep.read("META-INF/encryption.xml")
    if not raw:
        return False
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return False
    for data in root.iter():
        if _local(data.tag) != "encrypteddata":
            continue
        algo = next((e.get("Algorithm", "") for e in data.iter() if _local(e.tag) == "encryptionmethod"), "")
        uri = next((e.get("URI", "") for e in data.iter() if _local(e.tag) == "cipherreference"), "")
        if "font" in algo or "obfuscation" in algo or "0110" in algo:
            continue
        if unquote(uri).lstrip("/") in ep.spine:
            return True
    return False


def extract_cover(book_id: str) -> bool:
    """Save the EPUB's own cover image as cover.jpg (or the first big image of the first pages)."""
    folder = BOOKS / book_id
    try:
        ep = EpubBook(folder / "source.epub")
        cands = [ep.cover_href] if ep.cover_href else []
        for h in ep.spine[:2]:
            raw = (ep.read(h) or b"").decode("utf-8", "replace")
            for src in re.findall(r'(?:src|xlink:href|href)\s*=\s*"([^"]+\.(?:jpe?g|png|gif|webp))"', raw, re.I):
                cands.append(EpubBook.resolve(posixpath.dirname(h), src))
        for href in cands:
            raw = ep.read(href)
            if not raw:
                continue
            try:
                pix = _rgb(pymupdf.Pixmap(raw))
            except Exception:
                continue
            if pix.width >= 150 and pix.height >= 200:
                pix.save(folder / "cover.jpg", jpg_quality=88)
                return True
    except Exception:
        pass
    return False


def process_epub(book_id: str):
    folder = BOOKS / book_id
    (folder / "figures").mkdir(parents=True, exist_ok=True)
    for old in (folder / "figures").glob("*.png"):
        old.unlink()
    _set(book_id, status="processing", progress=0.0, message="Reading the EPUB")
    ep = EpubBook(folder / "source.epub")
    if not ep.spine:
        raise ValueError("This EPUB has no readable chapters")
    if _drm_protected(ep):
        raise ValueError("This EPUB is DRM-protected (locked to a store's app), so it can't be read here")
    if hocr.is_hocr(ep):  # a scanned book packed by the Internet Archive: one OCR'd page per file
        return _process_hocr(book_id, ep)
    (folder / "page_images.json").unlink(missing_ok=True)

    st = dict(items=[], anchors={}, page=1, labels=[""], page_has_items=False, has_pagebreaks=False,
              words=0, figs=[], seen_imgs=set(), epub=ep, book_id=book_id)
    if ep.cover_href:
        st["seen_imgs"].add(ep.cover_href)  # the cover is shown on the shelf, not as a figure
    for i, href in enumerate(ep.spine):
        raw = ep.read(href)
        if raw is None:
            continue
        p = _ChapterParser(href, st)
        p.feed(raw.decode("utf-8", "replace"))
        p.close()
        p.flush()
        _set(book_id, progress=round(0.85 * (i + 1) / len(ep.spine), 3),
             message=f"Reading section {i + 1} of {len(ep.spine)}")

    items = _tidy(st)
    if not items:
        raise ValueError("No readable text found in this EPUB (it may be DRM-protected)")

    # pages: the print edition's page numbers if present, otherwise ~300-word screens
    if st["has_pagebreaks"]:
        labels = st["labels"][:st["page"]]
    else:
        page, words = 1, 0
        for it in items:
            it["page"] = page
            words += len(it["text"].split())
            if words >= WORDS_PER_PAGE:
                page, words = page + 1, 0
        n = items[-1]["page"]
        labels = [str(i) for i in range(1, n + 1)]
    n_pages = max(it["page"] for it in items)
    labels = (labels + [""] * n_pages)[:n_pages]

    for seq, it in enumerate(items):
        it["seq"] = seq

    # chapters from the book's own table of contents
    toc = ep.toc()
    starts = []
    if toc:
        def seq_of(target):
            if target in st["anchors"]:
                return st["anchors"][target]
            return st["anchors"].get(urldefrag(target)[0])

        lv1 = [t for t in toc if t[0] == 1]
        max_lvl = 2 if len(lv1) < 4 else 1
        for lvl, title, target in toc:
            if lvl > max_lvl or not title:
                continue
            s = seq_of(target)
            if s is not None and s < len(items):
                starts.append((s, title))
    if len(starts) < 2:  # the EPUB's own table of contents is missing or useless: use the printed Contents page
        starts = _starts_from_printed_contents(items)
    chapters = _chapters_from_starts(starts, items) if len(starts) >= 2 else detect_chapters(_NoToc(), items, n_pages)

    for ch in chapters:
        ch["title"] = _full_title(ch, items)
    for it in items:
        if it["kind"] == "h" and CHAPTER_RE.match(it["text"]) and len(it["text"]) < 90:
            it["level"] = 1

    save_book(book_id, items, chapters, labels, ep.author, 0, page_count=n_pages)
    _finish(book_id, ep)


def _process_hocr(book_id, ep):
    items, labels, starts = hocr.build(
        ep, book_id, lambda p, m: _set(book_id, progress=round(p, 3), message=m))
    if not items:
        raise ValueError("No readable text found in this scanned EPUB")
    n_pages = len(labels)
    for seq, it in enumerate(items):
        it["seq"] = seq
    chapters = _chapters_from_starts(starts, items) if len(starts) >= 2 else detect_chapters(_NoToc(), items, n_pages)
    save_book(book_id, items, chapters, labels, ep.author, ocr_count=n_pages, page_count=n_pages)
    _finish(book_id, ep, scanned=True)


def _finish(book_id, ep, scanned=False):
    """Cover and title from the EPUB itself (a scanned book's metadata title is usually a file name)."""
    with db.db() as con:
        row = con.execute("SELECT title_source, cover_source FROM books WHERE id=?", (book_id,)).fetchone()
    has_cover = (not scanned and row["cover_source"] in (None, "epub", "page") and extract_cover(book_id))
    with db.db() as con:
        if has_cover:  # the EPUB's own cover: no need to look one up online
            con.execute("UPDATE books SET cover_source=COALESCE(cover_source, 'epub'),"
                        " cover_version=COALESCE(cover_version,0)+1 WHERE id=?", (book_id,))
        if ep.title and not scanned and row["title_source"] != "user":
            con.execute("UPDATE books SET title=?, author=COALESCE(NULLIF(?, ''), author), title_source='auto',"
                        " book_info=? WHERE id=?",
                        (ep.title, ep.author, json.dumps({"publisher": (ep.meta.get("publisher") or [""])[0],
                                                          "year": ((ep.meta.get("date") or [""])[0])[:4]}),
                         book_id))


# browser print-outs turned into EPUBs: "file:///C|/…/book.html (1 of 7) [2/20/2001 3:14:06 AM]"
PRINT_FOOTER = re.compile(r"(?:file:///|https?://)\S[^\[\]]*?(?:\(\d+ of \d+\)\s*)?\[[\d/.\-]+\s+[\d:]+(?:\s*[AP]M)?\]", re.I)
FIG_LABEL = re.compile(r"^(fig(ure)?s?\.?|plate|map|table|illustration|diagram|chart)\s*[\dIVXLC]", re.I)
SENTENCE_END = re.compile(r"[.!?…][\"”’')\]]*$")
NAV_WORDS = {"previous", "next", "prev", "home", "back", "top", "contents", "table of contents", "back to top"}
TERMINAL = tuple('.!?:;"”’)]…')


def _tidy(st):
    """Remove print-out leftovers (URL footers, running headers, PREVIOUS/NEXT links) and rejoin
    paragraphs that a printed page break cut in two. Keeps table-of-contents anchors pointing right."""
    items = st["items"]
    for it in items:
        if "//" in it["text"]:
            it["text"] = re.sub(r"\s{2,}", " ", PRINT_FOOTER.sub(" ", it["text"])).strip()
        # "ln the years…": OCR'd capital I read as a lower-case l (never an English word at a sentence start)
        it["text"] = re.sub(r"(^|[.!?]\s+)ln(?= [a-z])", r"\1In", it["text"])
    # short lines that repeat all through the book (digits ignored: "… Chapter 2", "… Chapter 8")
    key = lambda t: re.sub(r"\d+", "#", t.lower()).strip(" .")
    reps = {}
    for it in items:
        if it["kind"] in ("p", "h") and len(it["text"]) < 100:
            reps[key(it["text"])] = reps.get(key(it["text"]), 0) + 1
    n_chapters = max(1, sum(1 for it in items if it["kind"] == "h" and it["level"] == 1))

    def junk(it):
        t = it["text"]
        if it["kind"] == "fig":
            return False
        if not any(c.isalnum() for c in t):
            return True
        if t.lower().strip(" .«»<>|") in NAV_WORDS:
            return True
        k = key(t)
        return len(t) < 100 and reps.get(k, 0) >= max(5, n_chapters // 2) and not CHAPTER_RE.match(t) \
            and not re.match(r"^(fig|figure|table|plate|map)\b", t, re.I)

    # the running header's fixed part ("A Brief History of Time - Stephen Hawking") also turns up glued
    # to the start of a block, or alone where it appears too rarely to count as repeated
    for it in items:
        it["junk"] = junk(it)  # decide before the headers are stripped below
    heads = {re.split(r"\.\.\.|…", it["text"])[0].strip() for it in items if it["junk"] and len(it["text"]) >= 20}
    heads = sorted((h for h in heads if len(h) >= 15), key=len, reverse=True)
    for it in items:
        if it["kind"] != "fig" and not it["junk"]:
            for h in heads:
                if it["text"].startswith(h):
                    it["text"] = it["text"][len(h):].lstrip(" .…")
                    break

    out, remap, last_p = [], {}, None
    for i, it in enumerate(items):
        remap[i] = len(out)
        if it.pop("junk") or (not it["text"] and it["kind"] != "fig"):
            continue
        # a short "Figure 2:1" line right after an uncaptioned picture is that picture's caption
        if (it["kind"] == "p" and out and out[-1]["kind"] == "fig" and not out[-1]["text"]
                and len(it["text"]) <= 120 and FIG_LABEL.match(it["text"])):
            out[-1]["text"] = it["text"]
            continue
        if (it["kind"] == "p" and last_p is not None and it["text"][:1].islower()
                and not SENTENCE_END.search(last_p["text"].rstrip("⁰¹²³⁴⁵⁶⁷⁸⁹ "))
                and not it["text"].startswith(("• ",))):
            last_p["text"] = f"{last_p['text']} {it['text']}"  # paragraph cut by a page break
            continue
        out.append(it)
        if it["kind"] == "p":
            last_p = it
        elif it["kind"] == "h":
            last_p = None
    remap[len(items)] = len(out)
    st["anchors"] = {k: min(remap.get(v, len(out)), max(0, len(out) - 1)) for k, v in st["anchors"].items()}
    return out


GENERIC_TITLE = re.compile(r"^((chapter|part|book|section)\s+)?([\divxlc]+|one|two|three|four|five|six|seven|eight|nine|"
                           r"ten|eleven|twelve|thirteen|fourteen|fifteen|twenty)\.?$", re.I)


def _full_title(ch, items):
    """'CHAPTER 1' from the table of contents + the heading under it -> 'Chapter 1: Our Picture of the Universe'.
    The chapter's opening headings also become level-1 headings."""
    title = ch["title"]
    heads = []
    for it in items[ch["start"]:min(ch["start"] + 3, ch["end"] + 1)]:
        if it["kind"] != "h":
            break
        heads.append(it)
    for it in heads:
        it["level"] = 1
    if GENERIC_TITLE.match(title.strip()):
        rest = [h["text"] for h in heads if _norm_t(h["text"]) != _norm_t(title)]
        if rest and len(rest[0]) <= 90:
            return f"{title_case(title)}: {title_case(rest[0])}"
    return title_case(title)


def _norm_t(s):
    return re.sub(r"[^a-z0-9]+", "", s.lower())


CONTENTS_ENTRY = re.compile(r"^(?:chapter\s+)?(\d{1,3})[.):]?\s+(\S.{1,100})$", re.I)


def _starts_from_printed_contents(items):
    """Find a printed Contents list ("1. A Film is Born", "2. …" as consecutive short lines) and locate each
    title again later in the book, where its chapter starts. Those blocks become level-1 headings."""
    best, run = [], []
    for i, it in enumerate(items):
        m = CONTENTS_ENTRY.match(it["text"]) if it["kind"] in ("p", "h") and len(it["text"]) <= 110 else None
        if m:
            run.append((i, int(m.group(1)), m.group(2)))
            continue
        if it["kind"] == "h" and run:  # part headings ("Book Two") may sit between entries
            continue
        if len(run) > len(best):
            best = run
        run = []
    if len(run) > len(best):
        best = run
    best = [e for k, e in enumerate(best) if e[1] == (best[k - 1][1] + 1 if k else e[1])] if best else []
    if len(best) < 4 or best[0][1] > 2:
        return []
    key = lambda t: re.sub(r"[^a-z0-9]+", "", t.lower())
    starts, pos = [], best[-1][0] + 1
    for _, num, title in best:
        want = key(title)[:40]
        for j in range(pos, len(items)):
            it = items[j]
            m = CONTENTS_ENTRY.match(it["text"]) if len(it["text"]) <= 140 else None
            if m and int(m.group(1)) == num and key(m.group(2)).startswith(want[:25]):
                it["kind"], it["level"] = "h", 1
                starts.append((j, f"{num}. {it['text'][m.start(2):].strip()}"))
                pos = j + 1
                break
    return starts if len(starts) >= 0.6 * len(best) else []


class _NoToc:
    def get_toc(self, simple=True):
        return []


def _chapters_from_starts(starts, items):
    by_seq = {}
    for seq, title in sorted(starts):
        title = title[:120]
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
