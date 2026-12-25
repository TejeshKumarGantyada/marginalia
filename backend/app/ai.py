"""AI helpers: Gemini (free tier) first, local Ollama as fallback. Every answer is cached."""
import asyncio
import hashlib
import json
import re
import time

import httpx

from . import config, db

SYSTEM = ("You are Marginalia, a patient reading companion built into an e-reader. "
          "Be accurate, concise and plain-spoken. Never invent facts; if unsure, say so briefly.")

_gemini_blocked_until = 0.0


class AIError(Exception):
    pass


def gemini_available() -> bool:
    return bool(config.GEMINI_API_KEY) and time.time() >= _gemini_blocked_until


_model_busy_until: dict[str, float] = {}


class _Busy(AIError):
    """Model overloaded or rate-limited: worth trying another Gemini model."""


async def _gemini(prompt: str, system: str, want_json: bool) -> str:
    """Try the configured model, then lighter/older free models when it is busy or rate-limited."""
    global _gemini_blocked_until
    models = list(dict.fromkeys([config.GEMINI_MODEL, *config.GEMINI_FALLBACK_MODELS]))
    now = time.time()
    # models that were busy recently go to the back of the queue for a few minutes
    models.sort(key=lambda m: _model_busy_until.get(m, 0) > now)
    limited = 0
    last: AIError | None = None
    for model in models:
        try:
            return await _gemini_one(model, prompt, system, want_json)
        except _Busy as e:
            last = e
            limited += "limit" in str(e)
            _model_busy_until[model] = time.time() + 300
        except httpx.TimeoutException:
            last = _Busy("Gemini took too long to answer")
            _model_busy_until[model] = time.time() + 300
    if limited == len(models):
        _gemini_blocked_until = time.time() + 60
    raise last or AIError("Gemini is busy right now")


async def _gemini_one(model: str, prompt: str, system: str, want_json: bool) -> str:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    gen = {"temperature": 0.3}
    if want_json:
        gen["responseMimeType"] = "application/json"
    body = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {**gen, "thinkingConfig": {"thinkingBudget": 0}},
    }
    headers = {"x-goog-api-key": config.GEMINI_API_KEY}
    async with httpx.AsyncClient(timeout=httpx.Timeout(45, connect=10)) as c:
        r = await c.post(url, headers=headers, json=body)
        if r.status_code == 400 and "api key" not in r.text.lower():
            body["generationConfig"] = gen          # some models reject a thinking budget: retry without
            r = await c.post(url, headers=headers, json=body)
        if r.status_code in (500, 503):             # often a momentary spike: one quick retry
            await asyncio.sleep(1.5)
            r = await c.post(url, headers=headers, json=body)
    if r.status_code == 429:
        raise _Busy("Gemini's free daily/minute limit is reached")
    if r.status_code in (500, 503):
        raise _Busy("Gemini is busy right now")
    if r.status_code == 404:
        raise _Busy(f"Gemini model {model} is not available")
    if r.status_code in (401, 403) or (r.status_code == 400 and "api key" in r.text.lower()):
        raise AIError("Gemini rejected the API key — check GEMINI_API_KEY in .env")
    if r.status_code >= 400:
        raise _Busy(f"Gemini model {model} could not answer (error {r.status_code})")
    data = r.json()
    try:
        parts = data["candidates"][0]["content"]["parts"]
    except (KeyError, IndexError):
        raise AIError("Gemini returned no answer (possibly blocked)")
    return "".join(p.get("text", "") for p in parts if not p.get("thought"))


async def _ollama(prompt: str, system: str, want_json: bool) -> str:
    body = {
        "model": config.OLLAMA_MODEL,
        "stream": False,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}],
        "options": {"temperature": 0.3, "num_ctx": 8192},
    }
    if want_json:
        body["format"] = "json"
    try:
        async with httpx.AsyncClient(timeout=240) as c:
            r = await c.post(f"{config.OLLAMA_URL}/api/chat", json=body)
    except httpx.HTTPError:
        raise AIError("the local model isn't running (open the Ollama app to use it as a backup)")
    if r.status_code >= 400:
        raise AIError(f"Ollama error {r.status_code}: {r.text[:200]}")
    return r.json()["message"]["content"]


def parse_json(text: str) -> dict:
    t = text.strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", t, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    return {"_raw": text.strip()}


async def complete(prompt: str, want_json=False, system=SYSTEM, local_only=False):
    """Returns (text, provider). Tries Gemini, then Ollama."""
    errors = []
    if gemini_available() and not local_only:
        try:
            return await _gemini(prompt, system, want_json), "gemini"
        except (AIError, httpx.HTTPError) as e:
            errors.append(str(e) or e.__class__.__name__)
    try:
        return await _ollama(prompt, system, want_json), "ollama"
    except AIError as e:
        errors.append(str(e))
    raise AIError("Couldn't get an answer: " + "; and ".join(errors) + ". Please try again in a moment.")


async def cached(cache_parts: list, prompt: str, want_json=False, refresh=False, cache_only=False):
    """Cached completion. A cached local-model answer is upgraded when Gemini is available.
    cache_only: return a saved answer if there is one, otherwise (None, None, False) — never calls an AI."""
    key = hashlib.sha256(json.dumps(cache_parts, ensure_ascii=False).encode()).hexdigest()
    if not refresh:
        with db.db() as con:
            row = con.execute("SELECT provider, response FROM ai_cache WHERE key=?", (key,)).fetchone()
        if row and (cache_only or not (row["provider"] == "ollama" and gemini_available())):
            result = json.loads(row["response"])
            return result, row["provider"], True
    if cache_only:
        return None, None, False
    text, provider = await complete(prompt, want_json)
    result = parse_json(text) if want_json else text.strip()
    with db.db() as con:
        con.execute("INSERT OR REPLACE INTO ai_cache(key, provider, response) VALUES (?,?,?)",
                    (key, provider, json.dumps(result, ensure_ascii=False)))
    return result, provider, False


def _clip(text: str, around: str, limit=1800) -> str:
    if len(text) <= limit:
        return text
    i = max(text.find(around), 0)
    a = max(0, i - limit // 2)
    return ("…" if a else "") + text[a:a + limit] + "…"


# ------------------------------------------------------------------ tasks

async def define(book_title: str, word: str, sentence: str, paragraph: str, refresh=False, cache_only=False):
    prompt = f"""Book: "{book_title}"
Passage (context):
\"\"\"{_clip(paragraph, sentence)}\"\"\"

Sentence: "{sentence}"
The reader tapped: "{word}"

Explain what "{word}" means exactly as it is used in this sentence. Reply with JSON only, using these keys:
- "word": the tapped word
- "base_form": its dictionary form
- "part_of_speech": e.g. noun, verb, adjective, proper noun
- "kind": one of "word", "person", "place", "organization", "event", "term"
- "meaning_in_context": 1-2 plain sentences on what it means HERE, in this sentence
- "general_meaning": its usual dictionary meaning in a few words, or "" if the same as above
- "note": short extra help if useful: who a person was, background for a historical or scientific term, or the idiom/phrase the word is part of (e.g. "raise the siege" = end the siege). "" if nothing to add.
For people, places and events use general knowledge plus this passage, but do not reveal what happens later in a novel."""
    return await cached(["define", 1, word.lower().strip(), sentence.strip()], prompt, want_json=True, refresh=refresh,
                        cache_only=cache_only)


MODES = {
    "simplify": ("Rewrite the selected text in simple, everyday {lang} that a 12-year-old could follow. "
                 "Keep the full meaning, replace hard words and long sentences, and keep it about the same length or shorter. "
                 "Output only the rewritten text."),
    "explain": ("Explain the selected text to the reader in {lang}: what it says, what it means, and any background "
                "(historical, scientific or cultural) needed to understand it. Use the surrounding passage for context. "
                "Keep it short: 3-6 sentences, or a few bullet points if that is clearer. Do not reveal later plot events of a novel."),
    "translate": ("Translate the selected text into {lang}. Keep the meaning and tone, and write natural {lang}, "
                  "not word-for-word. Output only the translation."),
}


async def explain(mode: str, book_title: str, text: str, paragraph: str, lang: str = "English", refresh=False):
    if mode not in MODES:
        raise AIError(f"Unknown mode {mode}")
    instruction = MODES[mode].format(lang=lang)
    ctx = ""
    if paragraph and len(paragraph) > len(text) + 40:
        ctx = f'Surrounding passage (context only):\n"""{_clip(paragraph, text[:60])}"""\n\n'
    prompt = f'Book: "{book_title}"\n{ctx}Selected text:\n"""{text}"""\n\n{instruction}\nUse Markdown only for bullets or bold.'
    return await cached(["explain", 1, mode, lang, text.strip()], prompt, refresh=refresh)


SUMMARY_SPEC = """Reply with JSON only, using these keys:
- "short": a 2-3 sentence overview of the chapter
- "key_points": 4-8 key points (main ideas, arguments, events, discoveries, important dates), each one sentence
- "detailed": a fuller summary in 3-6 short paragraphs (Markdown allowed)
- "people": names of the important people in this chapter (may be empty)
- "terms": important terms or concepts introduced, each as "term: short definition" (may be empty)"""


async def summarize(book_title: str, chapter_title: str, text: str):
    """Returns (summary_dict, provider). Long chapters are condensed in pieces for the local model."""
    head = f'Book: "{book_title}"\nChapter: "{chapter_title}"\n\n'
    if gemini_available():
        try:
            out, prov = await complete(head + f'Chapter text:\n"""{text[:600000]}"""\n\n' + SUMMARY_SPEC, want_json=True)
            if prov == "gemini":
                return parse_json(out), prov
        except AIError:
            pass
    # local model: map-reduce over chunks
    chunks, step = [], 9000
    for i in range(0, len(text), step):
        chunks.append(text[i:i + step])
    if len(chunks) > 1:
        notes = []
        for i, ch in enumerate(chunks):
            out, _ = await complete(head + f'Part {i + 1} of {len(chunks)} of the chapter:\n"""{ch}"""\n\n'
                                    "Write 4-8 bullet points with the key ideas, events, people and dates in this part.",
                                    local_only=True)
            notes.append(out.strip())
        material = "Notes on each part of the chapter, in order:\n" + "\n\n".join(notes)
    else:
        material = f'Chapter text:\n"""{text}"""'
    out, prov = await complete(head + material + "\n\n" + SUMMARY_SPEC, want_json=True, local_only=True)
    return parse_json(out), prov


async def status():
    ollama = {"ok": False, "model": config.OLLAMA_MODEL}
    try:
        async with httpx.AsyncClient(timeout=3) as c:
            r = await c.get(f"{config.OLLAMA_URL}/api/tags")
        names = [m["name"] for m in r.json().get("models", [])]
        ollama["ok"] = any(n.split(":")[0] == config.OLLAMA_MODEL.split(":")[0] for n in names)
        ollama["installed"] = names
    except Exception:
        pass
    return {
        "gemini": {"configured": bool(config.GEMINI_API_KEY), "model": config.GEMINI_MODEL,
                   "rate_limited": bool(config.GEMINI_API_KEY) and not gemini_available()},
        "ollama": ollama,
    }
