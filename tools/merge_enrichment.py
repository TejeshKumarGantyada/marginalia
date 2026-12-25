"""Merge a JSON fragment into data/books/<id>/enrichment.json.

    python tools/merge_enrichment.py <book_id> <fragment.json>

A fragment may hold chapter entries ({"7": {...}}) or top-level sections ({"people": [...], ...}).
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
book_id, frag = sys.argv[1], json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
f = ROOT / "data" / "books" / book_id / "enrichment.json"
d = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {"version": 1, "source": "claude", "chapters": {}}
for k, v in frag.items():
    if k.isdigit():
        d.setdefault("chapters", {})[k] = v
    else:
        d[k] = v
f.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
print(book_id, "chapters:", sorted(d.get("chapters", {}), key=int), "| sections:", [k for k in d if k in ("people", "timeline", "glossary", "places")])
