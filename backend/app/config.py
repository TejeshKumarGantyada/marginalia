import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")

DATA = Path(os.getenv("MARGINALIA_DATA", str(ROOT / "data")))
BOOKS = DATA / "books"
DB_PATH = DATA / "marginalia.db"
FRONTEND_DIST = ROOT / "frontend" / "dist"

# set on a server reachable from the internet: the site then asks for this password (see DEPLOY.md)
PASSWORD = os.getenv("MARGINALIA_PASSWORD", "").strip()

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-flash-latest").strip()
# tried in order when the main model is overloaded or rate-limited (each has its own free quota)
GEMINI_FALLBACK_MODELS = [m.strip() for m in os.getenv(
    "GEMINI_FALLBACK_MODELS", "gemini-flash-lite-latest,gemini-2.5-flash").split(",") if m.strip()]
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "llama3.2").strip()

# optional: your own free Google Books API key (console.cloud.google.com -> enable "Books API" -> create key).
# Without it, cover lookup uses Google's shared no-key access, which often runs out for the day.
GOOGLE_BOOKS_API_KEY = os.getenv("GOOGLE_BOOKS_API_KEY", "").strip()
