import sqlite3
from contextlib import contextmanager

from .config import BOOKS, DATA, DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT DEFAULT '',
    filename TEXT,
    file_hash TEXT,
    page_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'queued',      -- queued | processing | ready | error
    progress REAL DEFAULT 0,
    message TEXT DEFAULT '',
    ocr_pages INTEGER DEFAULT 0,
    pos_chapter INTEGER DEFAULT 0,
    pos_seq INTEGER DEFAULT 0,
    pos_page INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    opened_at TEXT
);
CREATE TABLE IF NOT EXISTS chapters (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    title TEXT NOT NULL,
    start_seq INTEGER, end_seq INTEGER,
    start_page INTEGER, end_page INTEGER,
    words INTEGER DEFAULT 0,
    PRIMARY KEY (book_id, idx)
);
CREATE TABLE IF NOT EXISTS blocks (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    chapter_idx INTEGER NOT NULL,
    page INTEGER NOT NULL,
    kind TEXT NOT NULL,                -- p | h | fig
    level INTEGER DEFAULT 0,
    text TEXT DEFAULT '',
    figure_id INTEGER,
    PRIMARY KEY (book_id, seq)
);
CREATE INDEX IF NOT EXISTS blocks_chapter ON blocks(book_id, chapter_idx);
CREATE INDEX IF NOT EXISTS blocks_page ON blocks(book_id, page);
CREATE TABLE IF NOT EXISTS figures (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id INTEGER NOT NULL,
    page INTEGER NOT NULL,
    seq INTEGER,
    chapter_idx INTEGER,
    caption TEXT DEFAULT '',
    width INTEGER, height INTEGER,
    PRIMARY KEY (book_id, id)
);
CREATE TABLE IF NOT EXISTS summaries (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    chapter_idx INTEGER NOT NULL,
    provider TEXT,
    data TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (book_id, chapter_idx)
);
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
    text, book_id UNINDEXED, seq UNINDEXED, page UNINDEXED, chapter_idx UNINDEXED,
    tokenize='porter unicode61'
);
CREATE TABLE IF NOT EXISTS knowledge (
    book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    provider TEXT,
    data TEXT,
    created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS vocab (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id TEXT REFERENCES books(id) ON DELETE CASCADE,
    word TEXT NOT NULL,
    word_key TEXT NOT NULL,
    base_form TEXT DEFAULT '',
    part_of_speech TEXT DEFAULT '',
    meaning TEXT DEFAULT '',
    general TEXT DEFAULT '',
    note TEXT DEFAULT '',
    sentence TEXT DEFAULT '',
    chapter_idx INTEGER, seq INTEGER, page INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    due_at TEXT DEFAULT (datetime('now')),
    interval_days REAL DEFAULT 0,
    ease REAL DEFAULT 2.5,
    reps INTEGER DEFAULT 0,
    lapses INTEGER DEFAULT 0,
    UNIQUE (book_id, word_key)
);
CREATE TABLE IF NOT EXISTS highlights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    start INTEGER NOT NULL,
    "end" INTEGER NOT NULL,
    text TEXT NOT NULL,
    color TEXT DEFAULT 'yellow',
    note TEXT DEFAULT '',
    chapter_idx INTEGER, page INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS highlights_book ON highlights(book_id, seq);
CREATE TABLE IF NOT EXISTS chapter_reads (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    read INTEGER NOT NULL,
    PRIMARY KEY (book_id, idx)
);
CREATE TABLE IF NOT EXISTS ai_cache (
    key TEXT PRIMARY KEY,
    provider TEXT,
    response TEXT,
    created_at TEXT DEFAULT (datetime('now'))
);
"""


def connect() -> sqlite3.Connection:
    con = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    return con


@contextmanager
def db():
    con = connect()
    try:
        yield con
        con.commit()
    finally:
        con.close()


def init():
    DATA.mkdir(parents=True, exist_ok=True)
    BOOKS.mkdir(parents=True, exist_ok=True)
    with db() as con:
        con.executescript(SCHEMA)
        cols = {r["name"] for r in con.execute("PRAGMA table_info(books)")}
        if "page_labels" not in cols:  # printed page numbers, JSON list indexed by PDF page - 1
            con.execute("ALTER TABLE books ADD COLUMN page_labels TEXT DEFAULT '[]'")
        for col, ddl in (("title_source", "TEXT DEFAULT 'file'"),   # file | auto | user
                         ("cover_version", "INTEGER DEFAULT 0"),     # bumps when the cover image changes
                         ("cover_source", "TEXT"),                   # page | Open Library | Google Books
                         ("book_info", "TEXT"),                      # subtitle, year… (JSON)
                         ("format", "TEXT DEFAULT 'pdf'")):          # pdf | epub
            if col not in cols:
                con.execute(f"ALTER TABLE books ADD COLUMN {col} {ddl}")
        if "finished" not in cols:  # marked as read by the reader
            con.execute("ALTER TABLE books ADD COLUMN finished INTEGER DEFAULT 0")
        if "pos_updated_at" not in cols:  # when the reading position last moved (for "Where was I?")
            con.execute("ALTER TABLE books ADD COLUMN pos_updated_at TEXT")
        # build the search index for books processed before it existed
        indexed = {r[0] for r in con.execute("SELECT DISTINCT book_id FROM blocks_fts")}
        for (bid,) in con.execute("SELECT id FROM books WHERE status='ready'").fetchall():
            if bid not in indexed:
                index_book(con, bid)


def index_book(con, book_id: str):
    """(Re)build the full-text index for one book's text blocks."""
    con.execute("DELETE FROM blocks_fts WHERE book_id=?", (book_id,))
    con.execute(
        "INSERT INTO blocks_fts(text, book_id, seq, page, chapter_idx) "
        "SELECT text, book_id, seq, page, chapter_idx FROM blocks WHERE book_id=? AND kind IN ('p','h','fig') AND text != ''",
        (book_id,))
