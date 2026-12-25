"""Post-OCR text cleanup.

Fixes the typical mistakes OCR makes on photographed book pages:
- look-alike words: "1S" -> is, "01" -> to, "UI" -> in, "LE" -> it/if, "dn" -> up, "SO" -> so
- misspelt words one letter off a word the book uses often ("Wagf" -> "Waqf", "Kashmin" -> "Kashmir")
  or a common English word ("dismantied" -> "dismantled")
- words glued together ("manyofthese" -> "many of these", "Wagfland.CGO" -> "Waqf land. CGO")
- footnote numbers stuck to words ("Muslims33" -> "Muslims³³")
Everything is conservative: a change is only made when the result is a known word.
"""
import re
from collections import Counter
from functools import lru_cache

from wordfreq import zipf_frequency

SUP = str.maketrans("0123456789", "⁰¹²³⁴⁵⁶⁷⁸⁹")
TOKEN_RE = re.compile(r"[A-Za-z0-9]+(?:['’][A-Za-z]+)?")
LETTERS = "abcdefghijklmnopqrstuvwxyz"


@lru_cache(maxsize=200_000)
def zf(word: str) -> float:
    return zipf_frequency(word.lower(), "en")


# ------------------------------------------------------------------ look-alike words

IS_FORMS = {"1S", "1s", "IS", "SI", "iS", "lS", "Is1"}
TO_FORMS = {"01", "O1", "0l", "Ol"}
IN_FORMS = {"UI", "U1", "uI", "Ul", "UL", "uL"}
SO_FORMS = {"SO", "sO", "OS"}
IT_FORMS = {"LE", "LT", "lT", "iT", "iE", "FT", "lE", "DE", "Ei", "IE", "1E", "lt", "E", "iu", "Lt"}
UP_FORMS = {"dn"}
IF_NEXT = {"you", "we", "they", "the", "a", "an", "one", "i", "he", "she", "there", "that", "this", "these",
           "those", "your", "our", "his", "her", "their", "not", "only", "anyone", "people", "any", "at", "all"}


def _is_word(tok: str) -> bool:
    return tok.isalpha()


def _lowerish(tok: str | None) -> bool:
    """A token that looks like running lowercase prose (not a heading in capitals)."""
    return bool(tok) and tok[0].islower()


def fix_lookalikes(text: str) -> str:
    parts = re.split(r"(\s+)", text)
    words = [(i, p) for i, p in enumerate(parts) if p and not p.isspace()]
    for k, (i, raw) in enumerate(words):
        core = raw.strip(".,;:!?\"'’”“()[]-—")
        if not core:
            continue
        prev = words[k - 1][1] if k > 0 else ""
        nxt = words[k + 1][1] if k + 1 < len(words) else ""
        prev_core = prev.strip(".,;:!?\"'’”“()[]-—")
        nxt_core = nxt.strip(".,;:!?\"'’”“()[]-—")
        sentence_start = (not prev) or prev.endswith((".", "!", "?", ":", "—", "-", '"', "”"))
        prev_is_caps_heading = len(prev_core) > 1 and prev_core.isupper()
        in_prose = (_lowerish(nxt_core) or nxt_core in {"a", "I"}) and not prev_is_caps_heading
        new = None
        if core in {"1S", "1s", "lS"} and not prev_is_caps_heading:
            new = "is"                       # never a real word: always "is"
            if raw.endswith("-") or nxt == "-":
                parts[i] = raw.rstrip("-")
        elif core in IS_FORMS and in_prose and not sentence_start:
            new = "is"
        elif core in TO_FORMS and _is_word(prev_core) and _lowerish(nxt_core):
            new = "to"
        elif core in IN_FORMS and in_prose:
            new = "in"
        elif core in SO_FORMS and in_prose:
            new = "so"
        elif core in UP_FORMS and _is_word(prev_core):
            new = "up"
        elif core in IT_FORMS and in_prose:
            new = "if" if nxt_core.lower() in IF_NEXT else "it"
        elif (len(core) > 2 and core[0] == "I" and core[1].islower() and core.isalpha()
              and zf(core[1:]) >= 4.0 and zf(core) < zf(core[1:]) - 2.0):
            new = "I " + core[1:]          # "Ido" -> "I do", "Iwill" -> "I will"
            sentence_start = False
        if new:
            if sentence_start:
                new = new.capitalize()
            parts[i] = raw.replace(core, new, 1)
    return "".join(parts)


# ------------------------------------------------------------------ book-level spelling

# letters OCR typically confuses with each other (only these swaps are tried)
CONFUSABLE = {
    "g": "q", "q": "g", "n": "ru", "r": "n", "i": "ljt", "l": "it", "t": "lf", "f": "t", "e": "co", "c": "e",
    "u": "nv", "h": "b", "b": "h", "a": "o", "o": "ae", "j": "i", "v": "uy", "y": "v", "m": "n",
}


def _edits1(w: str):
    """OCR-style one-step repairs: confusable letter swaps, stray letter at either end, rn<->m."""
    out = set()
    for i, ch in enumerate(w):
        for c in CONFUSABLE.get(ch, ""):
            out.add(w[:i] + c + w[i + 1:])
    if len(w) > 4:
        if w[0] in "efijlt":
            out.add(w[1:])     # stray leading mark read as a letter: "egenocide", "fworship"
        if w[-1] in "efijlt":
            out.add(w[:-1])    # stray trailing mark: "libertyl"
    out.add(w.replace("rn", "m"))
    out.add(w.replace("m", "rn"))
    out.discard(w)
    return out


class BookSpeller:
    """Learns the book's own vocabulary so names it uses often can fix their own misspellings."""

    def __init__(self, texts):
        self.count = Counter()
        for t in texts:
            for tok in TOKEN_RE.findall(t):
                if tok.isalpha():
                    self.count[tok.lower()] += 1
        self.fixes: dict[str, str] = {}
        # short words first, so glued long words can use their fixes ("Wagfland" -> "Waqf land")
        for w, n in sorted(self.count.items(), key=lambda kv: len(kv[0])):
            if len(w) < 4 or zf(w) >= 1.0:
                continue
            if len(w) >= 6 and self._splittable(w):
                continue  # "andits" is "and its", not "bandits"
            best, best_score = None, 0.0
            for c in _edits1(w):
                bc = self.count.get(c, 0)
                common = zf(c) >= 3.0
                book_backed = bc >= 2 * n + 3
                if not (common or book_backed):
                    continue
                score = bc * 10 + zf(c)
                if score > best_score:
                    best, best_score = c, score
            if best:
                self.fixes[w] = best

    def known(self, w: str) -> bool:
        w = w.lower()
        if len(w) <= 3:
            return zf(w) >= 5.0 or w in ("a", "i")   # short pieces must be very common words
        return zf(w) >= 3.0 or (self.count.get(w, 0) >= 5 and zf(w) > 0) or w in getattr(self, "fixes", {}).values()

    def _splittable(self, w: str) -> bool:
        return self.split_glued(w) != w

    def correct_word(self, tok: str) -> str:
        low = tok.lower()
        fix = self.fixes.get(low)
        if not fix:
            return tok
        if tok[0].isupper() and not self._book_backed(low, fix):
            return tok  # proper nouns: only trust the book's own spelling, not general English
        if tok.isupper():
            return fix.upper()
        return fix.capitalize() if tok[0].isupper() else fix

    def _book_backed(self, w, fix):
        return self.count.get(fix, 0) >= 2 * self.count.get(w, 0) + 3

    # -------------------------------------------------------------- glued words

    @lru_cache(maxsize=50_000)
    def split_glued(self, tok: str) -> str:
        """'manyofthese' -> 'many of these'; 'IndependenceHindu' -> 'Independence Hindu'."""
        if len(tok) < 6 or not tok.isalpha():
            return tok
        if zf(tok) >= 1.0 or tok.lower() in getattr(self, "fixes", {}):
            return tok
        camel = re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])", tok)
        if len(camel) > 1 and all(self.known(p) or self.fixes.get(p.lower()) for p in camel):
            return " ".join(self.correct_word(p) for p in camel)
        low = tok.lower()
        n = len(low)
        best: list = [None] * (n + 1)
        best[0] = (0, 0.0, [])
        for i in range(1, n + 1):
            for j in range(max(0, i - 18), i):
                if best[j] is None:
                    continue
                piece = low[j:i]
                if len(piece) == 1 and piece not in ("a", "i"):
                    continue
                if not self.known(piece):
                    fixed = getattr(self, "fixes", {}).get(piece)
                    if not fixed:
                        continue
                    piece = fixed
                pieces, score = best[j][0] + 1, best[j][1] + zf(piece)
                cand = (pieces, -score, best[j][2] + [piece])
                if best[i] is None or (cand[0], cand[1]) < (best[i][0], best[i][1]):
                    best[i] = cand
        if best[n] is None or best[n][0] > max(2, n // 3) or best[n][0] < 2:
            return tok
        words = best[n][2]
        if tok[0].isupper():
            words[0] = words[0].capitalize()
        if words[0] == "i" or (len(words[0]) == 1 and tok[0] == "I"):
            words[0] = "I"
        return " ".join("I" if w == "i" else w for w in words)

    def fix_text(self, text: str) -> str:
        def repl(m):
            tok = m.group(0)
            if not tok.isalpha():
                return tok
            fixed = self.correct_word(tok)
            if fixed == tok:
                fixed = self.split_glued(tok)
            return fixed
        return re.sub(r"[A-Za-z]+", repl, text)


# ------------------------------------------------------------------ spacing & footnotes

def fix_spacing(text: str) -> str:
    text = re.sub(r"([a-z])([.;:!?])([A-Z])", r"\1\2 \3", text)        # end.Start
    text = re.sub(r"([A-Za-z]),([A-Za-z])", r"\1, \2", text)              # word,word
    text = re.sub(r"(\d),([a-z])", r"\1, \2", text)                       # 1925,to
    text = re.sub(r"\s+([,.;:!?])(?=\s|$)", r"\1", text)                  # word , -> word,
    text = re.sub(r"\(\s+", "(", text)
    text = re.sub(r"\s+\)", ")", text)
    text = re.sub(r"\s*[-–]\s*[-–]+\s*", "—", text)                      # -- -> em dash
    text = re.sub(r"\b(1S|1s|lS)\s+[-–]\s+", r"\1 ", text)                # "1S - now" (stray mark after "is")
    text = re.sub(r" {2,}", " ", text)
    return text.strip()


def fix_footnotes(text: str) -> str:
    # OCR reads a closing quote before a note number as '>': "wants. >12" -> wants.” 12
    # (the number itself is raised later by FootnoteSequencer, which checks the 1, 2, 3… order)
    return re.sub(r"([a-z.,;?!'’])\s?[>»](\d{1,3})\b", lambda m: m.group(1) + "” " + m.group(2), text)


def clean_ocr_text(text: str, speller: BookSpeller | None) -> str:
    text = fix_spacing(text)
    text = fix_lookalikes(text)
    if speller:
        text = speller.fix_text(text)
    return fix_footnotes(text)


def clean_pdf_text(text: str) -> str:
    return fix_footnotes(fix_spacing(text))


# ------------------------------------------------------------------ footnotes by sequence

_SUP_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹"
_FROM_SUP = str.maketrans(_SUP_DIGITS, "0123456789")
_NOTE_RE = re.compile(
    r"(?P<sup>[⁰¹²³⁴⁵⁶⁷⁸⁹]+)"                                        # already raised
    r"|(?P<year>\b(?:\d{1,3}(?:,\d{3})+|(?:1[0-9]|20)\d{2}))\.(?P<yn>\d{1,3})(?=\s|$|[,;:])"  # "1857.52", "34,563.17"
    r"|(?P<sp>\s?)(?<!\d)(?<!\d[.,])(?P<num>\d{1,3})(?!\d)(?![.,]\d)"   # a bare number
)
_PUNCT = set(".,;:!?'’”\")]")
_MONTHS = {"january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
           "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec"}
# a number right after these words is part of the sentence ("on 19 January", "Section 40", "chapter 5")
_NUMBER_WORDS = {"on", "in", "by", "of", "since", "until", "till", "from", "to", "about", "around", "nearly", "over",
                 "under", "the", "chapter", "section", "article", "articles", "page", "pages", "act", "verse", "verses",
                 "clause", "rule", "no", "number", "volume", "vol", "book", "part", "and", "or", "than", "at", "only",
                 "just", "some", "all", "every", "for", "with", "within", "after", "before", "during", "between"}


class FootnoteSequencer:
    """Footnote numbers run 1, 2, 3… through a book. OCR often loses the raised style and leaves them as
    ordinary numbers ("struck down, 10 the Congress", "1857.52"). A number becomes a raised footnote only
    if it is the next one in that sequence AND sits where a footnote would (after punctuation, glued to a
    word, or before a new sentence) — so real numbers like "33 per cent" or "19 January" are left alone."""

    WINDOW = 4  # tolerate a few footnotes the OCR missed entirely

    def __init__(self):
        self.expected = 1

    def _fits(self, v: int) -> bool:
        return self.expected <= v < self.expected + self.WINDOW

    def apply(self, text: str) -> str:
        out, last = [], 0
        for m in _NOTE_RE.finditer(text):
            if m.group("sup"):
                v = int(m.group("sup").translate(_FROM_SUP))
                if self.expected - 2 <= v <= self.expected + 12:
                    self.expected = v + 1
                continue
            if m.group("year"):
                v = int(m.group("yn"))
                if self._fits(v):
                    out.append(text[last:m.start("yn") - 1] + "." + m.group("yn").translate(SUP))
                    last = m.end()
                    self.expected = v + 1
                continue
            v = int(m.group("num"))
            glued_to_word = not m.group("sp") and m.start() > 0 and (text[m.start() - 1].isalpha() or text[m.start() - 1] in _PUNCT)
            # a number stuck to a word is a strong footnote sign: allow a wider gap (OCR may have lost several)
            fits = self._fits(v) or (glued_to_word and self.expected <= v < self.expected + 10)
            if not fits or m.start() == 0:
                if glued_to_word and text[m.start() - 1].isalpha() and v >= 10:
                    out.append(text[last:m.start()] + " " + m.group("num"))  # "Baghdadi350" -> "Baghdadi 350"
                    last = m.end()
                continue
            prev = text[m.start() - 1]
            after = text[m.end():m.end() + 3]
            glued = not m.group("sp") and (prev.isalpha() or prev in _PUNCT)
            after_punct = prev in _PUNCT
            new_sentence = after == "" or after[:1] in ".,;:)" or bool(re.match(r"\s+[A-Z“\"‘(]", after))
            prev_word = re.findall(r"[A-Za-z]+$", text[:m.start()].rstrip())
            next_word = re.match(r"\s*([A-Za-z]+)", text[m.end():m.end() + 15])
            numberish = (bool(prev_word) and prev_word[0].lower() in _NUMBER_WORDS) or (
                bool(next_word) and next_word.group(1).lower() in _MONTHS)
            spaced_word = prev.isalpha() and new_sentence and not numberish
            if glued or after_punct or spaced_word:
                out.append(text[last:m.start()] + m.group("num").translate(SUP))
                last = m.end()
                self.expected = v + 1
        out.append(text[last:])
        return "".join(out)


# ------------------------------------------------------------------ drop caps

def fix_drop_caps(paras: list) -> list:
    """A big first letter ('E' + 'ver since…') is often read as its own paragraph. Put it back."""
    out = list(paras)
    i = 0
    while i < len(out):
        t = out[i]["text"].strip()
        if len(t) == 1 and t.isalpha() and t.isupper():
            letter = t
            done = False
            for j in [i + 1, i - 1, i + 2]:
                if not (0 <= j < len(out)) or j == i:
                    continue
                words = out[j]["text"].split(" ")
                for k, w in enumerate(words[:14]):
                    core = re.sub(r"[^A-Za-z]", "", w)
                    if not core or not core[0].islower():
                        continue
                    joined = letter + core
                    if zf(joined) >= 3.0 and zf(joined) - zf(core) >= 1.0:
                        words[k] = w.replace(core, joined, 1)
                        out[j]["text"] = " ".join(words)
                        done = True
                        break
                if done:
                    break
            if done:
                out.pop(i)
                continue
        i += 1
    return out
