"""Build the offline English dictionary from WordNet (free, Princeton WordNet licence).

    backend\\.venv\\Scripts\\python tools\\build_dictionary.py

Writes data/dictionary/<shard>.json, one small file per first two letters, so the reader (and a phone with
no connection) only needs the shard for the tapped word. Each shard:
    {"w": {"lemma": [[pos, gloss, example, [synonyms]], ...]},
     "x": {"irregular form": ["base", ...]}}          # went -> go, mice -> mouse, better -> good
WordNet is downloaded once with nltk into data/nltk_data (≈10 MB).
"""
import json
import re
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "dictionary"
NLTK = ROOT / "data" / "nltk_data"

POS = {"n": "noun", "v": "verb", "a": "adjective", "s": "adjective", "r": "adverb"}
MAX_SENSES = 12


def shard(word: str) -> str:
    """Same rule as frontend/src/dictionary.ts: first two a–z letters, else '_'."""
    s = re.sub(r"[^a-z]", "", word.lower())[:2]
    return s if len(s) == 2 else (s + "_" if s else "__")


def main():
    import nltk
    nltk.data.path.insert(0, str(NLTK))
    try:
        from nltk.corpus import wordnet as wn
        wn.ensure_loaded()
    except LookupError:
        nltk.download("wordnet", download_dir=str(NLTK), quiet=True)
        from nltk.corpus import wordnet as wn
        wn.ensure_loaded()

    words: dict[str, list] = {}
    for name in sorted({l.lower() for l in wn.all_lemma_names()}):
        senses = []
        # commonest senses first (WordNet's usage counts), keeping WordNet's order for ties
        ranked = sorted(enumerate(wn.synsets(name)),
                        key=lambda t: (-sum(l.count() for l in t[1].lemmas() if l.name().lower() == name), t[0]))
        for i, (_, syn) in enumerate(ranked[:MAX_SENSES]):
            syns = [l.replace("_", " ") for l in syn.lemma_names() if l.lower() != name][:5]
            ex = syn.examples()[0] if syn.examples() and i < 4 else ""
            senses.append([POS.get(syn.pos(), syn.pos()), syn.definition(), ex, syns])
        if senses:
            words[name.replace("_", " ")] = senses

    shards: dict[str, dict] = defaultdict(lambda: {"w": {}, "x": {}})
    for w, senses in words.items():
        shards[shard(w)]["w"][w] = senses
    # irregular forms (went -> go) from WordNet's exception lists
    for pos, exc in wn._exception_map.items():
        for form, bases in exc.items():
            form = form.replace("_", " ")
            xs = shards[shard(form)]["x"].setdefault(form, [])
            for b in bases:
                b = b.replace("_", " ")
                if b != form and b not in xs:
                    xs.append(b)

    OUT.mkdir(parents=True, exist_ok=True)
    for f in OUT.glob("*.json"):
        f.unlink()
    total = 0
    for key, data in shards.items():
        p = OUT / f"{key}.json"
        p.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        total += p.stat().st_size
    with zipfile.ZipFile(NLTK / "corpora" / "wordnet.zip") as z:  # the licence has to travel with the data
        (OUT / "LICENSE.txt").write_bytes(z.read("wordnet/LICENSE"))
    (OUT / "index.json").write_text(json.dumps({"source": "WordNet 3.0 (Princeton University)",
                                                 "words": len(words), "shards": sorted(shards)}), encoding="utf-8")
    print(f"{len(words)} words in {len(shards)} shards, {total / 1e6:.1f} MB -> {OUT}")


if __name__ == "__main__":
    sys.exit(main())
