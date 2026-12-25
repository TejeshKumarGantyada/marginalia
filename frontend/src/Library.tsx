import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, coverUrl, type Book } from "./api";
import { Snippet } from "./Explore";
import { downloadBook, offlineInfo, offlineSupported } from "./offline";
import { AiDialog } from "./AiSetup";
import BookImg from "./BookImg";
import { makeBackup, restoreBackup, saveFile } from "./local/api";
import { LOCAL } from "./mode";
import { useSettings } from "./settings";
import { ConnectDialog, DownloadAll, DownloadButton, RemoteCards, ShelfError, updateFor, useShelf } from "./Shelf";

/** How far you are in a book, 0–100. */
const percent = (b: Book) =>
  b.finished
    ? 100
    : b.status === "ready" && (b.pos_seq > 0 || b.pos_page > 1) && b.page_count
      ? Math.min(100, Math.round((b.pos_page / b.page_count) * 100))
      : 0;

export default function Library() {
  const [books, setBooks] = useState<Book[] | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [uploading, setUploading] = useState<string[]>([]);
  const [drag, setDrag] = useState(false);
  const [settings, set] = useSettings();
  const input = useRef<HTMLInputElement>(null);
  const [dueWords, setDueWords] = useState(0);
  useEffect(() => {
    api
      .vocab()
      .then((r) => setDueWords(r.due))
      .catch(() => {});
  }, []);

  const refresh = useCallback(() => {
    api.books().then(setBooks).catch((e) => setError(String(e.message || e)));
  }, []);

  const shelf = useShelf(refresh); // stays empty on the PC version, where nothing connects it
  const [connecting, setConnecting] = useState(false);
  const [aiSetup, setAiSetup] = useState(false);
  const closeAi = useCallback(() => setAiSetup(false), []);
  const closeConnect = useCallback(() => setConnecting(false), []);

  useEffect(() => {
    document.title = "Marginalia";
    refresh();
  }, [refresh]);

  const busy = books?.some((b) => b.status === "queued" || b.status === "processing");
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(refresh, 1500);
    return () => clearInterval(t);
  }, [busy, refresh]);

  async function upload(files: FileList | File[]) {
    setError("");
    setNote("");
    for (const f of Array.from(files)) {
      if (LOCAL && /\.(pdf|epub)$/i.test(f.name)) {
        setError(`${f.name}: this site opens .marginalia files. Turn the book into one on your PC first (see SITE.md).`);
        continue;
      }
      if (LOCAL && /\.json$/i.test(f.name)) {
        try {
          setNote(await restoreBackup(f));
        } catch (e) {
          setError(`${f.name}: ${(e as Error).message}`);
        }
        refresh();
        continue;
      }
      if (!LOCAL && !/\.(pdf|epub)$/i.test(f.name)) {
        setError(`${f.name} is not a PDF or EPUB`);
        continue;
      }
      setUploading((u) => [...u, f.name]);
      try {
        await api.upload(f);
      } catch (e) {
        setError(`${f.name}: ${(e as Error).message}`);
      } finally {
        setUploading((u) => u.filter((n) => n !== f.name));
        refresh();
      }
    }
  }

  async function remove(b: Book) {
    const text = LOCAL
      ? `Remove "${b.title}" from this device? Your highlights, words and place in the book are kept, and come back when you add its file again.`
      : `Remove "${b.title}" from your library? Its notes and summaries will be deleted too.`;
    if (!confirm(text)) return;
    await api.remove(b.id);
    refresh();
  }

  const backup = () =>
    makeBackup()
      .then((blob) => saveFile(`marginalia-backup-${new Date().toLocaleDateString("en-CA")}.json`, blob))
      .catch((e) => setError(e.message));

  async function rename(b: Book) {
    const title = prompt("Book title", b.title);
    if (title === null) return;
    const author = prompt("Author", b.author) ?? b.author;
    await api.rename(b.id, title, author);
    refresh();
  }

  const have = new Set(books?.map((b) => b.id));
  const current = books?.find((b) => b.status === "ready" && !b.finished && percent(b) > 0); // the list starts with the last opened
  const total = (books?.length || 0) + shelf.list.filter((b) => !have.has(b.id)).length;

  return (
    <div
      className={"library" + (drag ? " dragging" : "")}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDrag(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        upload(e.dataTransfer.files);
      }}
    >
      <header className="lib-header">
        <div className="brand">
          <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width={32} height={32} />
          <h1>Marginalia</h1>
        </div>
        <div className="lib-actions">
          <a className="btn" href="#/vocab" title="Your vocabulary notebook and flashcards">
            ★ Vocabulary{dueWords ? <span className="badge">{dueWords}</span> : null}
          </a>
          <button
            className="icon-btn"
            title="Theme"
            onClick={() =>
              set({ theme: settings.theme === "light" ? "sepia" : settings.theme === "sepia" ? "dark" : "light" })
            }
          >
            {settings.theme === "dark" ? "☾" : settings.theme === "sepia" ? "◐" : "☀"}
          </button>
          <button className="btn primary" onClick={() => input.current?.click()}>
            + Add<span className="add-word"> book</span>
          </button>
          <input
            ref={input}
            type="file"
            accept={LOCAL ? undefined : "application/pdf,.pdf,application/epub+zip,.epub"} // phones grey out file types they don't know
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) upload(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
      </header>

      {books && books.some((b) => b.status === "ready") && <LibrarySearch />}

      {error && (
        <div className="banner error" onClick={() => setError("")}>
          {error}
        </div>
      )}

      {note && (
        <div className="banner" onClick={() => setNote("")}>
          {note}
        </div>
      )}

      {books && books.length === 0 && uploading.length === 0 && !(LOCAL && shelf.list.length > 0) && (
        <div className="empty" onClick={() => input.current?.click()}>
          <div className="empty-art">📚</div>
          <h2>Your library is empty</h2>
          {LOCAL ? (
            <p>Tap to choose your .marginalia book files, or drop them here. They stay on this device and open offline.</p>
          ) : (
            <p>Drop a PDF or EPUB here, or tap to choose one. Scanned PDFs work too — Marginalia reads them with OCR.</p>
          )}
        </div>
      )}

      {current && (
        <a className="continue" href={`#/book/${current.id}`}>
          <div className="cover">
            <BookImg src={coverUrl(current.id, current.cover_version)} alt="" />
          </div>
          <div className="continue-body">
            <span className="continue-label">Continue reading</span>
            <h2>{current.title}</h2>
            {current.author && <div className="card-author">{current.author}</div>}
            <div className="bar">
              <span style={{ width: percent(current) + "%" }} />
            </div>
            <div className="continue-foot">
              <span className="btn primary">Continue</span>
              <small className="muted">
                {percent(current)}% read
              </small>
            </div>
          </div>
        </a>
      )}

      {books && total > 0 && (
        <div className="shelf-head">
          <h2>
            Your books <small>{total}</small>
          </h2>
          {LOCAL && <DownloadAll shelf={shelf} have={have} />}
        </div>
      )}
      {LOCAL && <ShelfError shelf={shelf} />}

      <div className="shelf">
        {uploading.map((n) => (
          <div className="card processing" key={"up-" + n}>
            <div className="cover placeholder">
              <span>{LOCAL ? "Adding…" : "Uploading…"}</span>
            </div>
            <div className="card-body">
              <div className="card-title">{n}</div>
            </div>
          </div>
        ))}
        {books?.map((b, i) => {
          const update = LOCAL && updateFor(shelf, b);
          const trouble = shelf.progress[b.id];
          const ready = b.status === "ready";
          const pct = percent(b);
          return (
            <div className={"card " + b.status} key={b.id} style={{ ["--i" as string]: i }}>
              <a
                className="cover"
                href={ready ? `#/book/${b.id}` : undefined}
                onClick={(e) => !ready && e.preventDefault()}
              >
                <BookImg src={coverUrl(b.id, b.cover_version)} alt="" loading="lazy" />
                {!ready && (
                  <div className="cover-overlay">
                    {b.status === "error" ? (
                      <span>Couldn’t process</span>
                    ) : (
                      <>
                        <div className="ring" style={{ ["--p" as string]: `${Math.round(b.progress * 100)}` }}>
                          {Math.round(b.progress * 100)}%
                        </div>
                        <small>{b.message || "Waiting…"}</small>
                      </>
                    )}
                  </div>
                )}
              </a>
              <div className="card-body">
                <div className="card-top">
                  <a className="card-title" href={ready ? `#/book/${b.id}` : undefined} title={b.title}>
                    {b.title}
                  </a>
                  <CardMenu title={b.title}>
                    {ready && !b.finished && (
                      <button
                        onClick={async () => {
                          await api.markBook(b.id, true);
                          refresh();
                        }}
                      >
                        Mark as read
                      </button>
                    )}
                    {ready && pct > 0 && (
                      <button
                        onClick={async () => {
                          if (!confirm(`Mark “${b.title}” as unread? Your reading position goes back to the start (highlights, notes and words are kept).`)) return;
                          await api.markBook(b.id, false);
                          refresh();
                        }}
                      >
                        Mark as unread
                      </button>
                    )}
                    <button onClick={() => rename(b)}>Edit title and author</button>
                    {ready && !LOCAL && (
                      <span className="stay">
                        <CoverButton book={b} onDone={refresh} />
                      </span>
                    )}
                    {!LOCAL && (b.status === "error" || ready) && <button onClick={() => api.reprocess(b.id).then(refresh)}>Re-process</button>}
                    <button className="danger" onClick={() => remove(b)}>
                      {LOCAL ? "Remove from this device" : "Remove"}
                    </button>
                  </CardMenu>
                </div>
                {b.author && <div className="card-author">{b.author}</div>}
                {ready && (
                  <div className="card-meta">
                    {pct > 0 && !b.finished && (
                      <div className="bar">
                        <span style={{ width: pct + "%" }} />
                      </div>
                    )}
                    <small>{b.finished ? "✓ Finished" : pct > 0 ? `${pct}%` : `${b.page_count} pages`}</small>
                  </div>
                )}
                {typeof trouble === "string" && <small className="err-text">{trouble}</small>}
                {b.status === "error" && <small className="err-text">{b.message}</small>}
                <div className="card-tools">
                  {update && <DownloadButton shelf={shelf} book={update} label="↓ Update" />}
                  {ready && !LOCAL && <OfflineButton id={b.id} epub={b.format === "epub"} />}
                </div>
              </div>
            </div>
          );
        })}
        {LOCAL && books && <RemoteCards shelf={shelf} have={have} from={books.length} />}
      </div>
      {LOCAL && books && (
        <p className="lib-foot">
          <button className="btn" onClick={() => setConnecting(true)}>
            {shelf.connected ? "GitHub library settings" : "Connect your GitHub library"}
          </button>{" "}
          <button className="btn" onClick={() => setAiSetup(true)}>
            AI answers
          </button>
        </p>
      )}
      {aiSetup && <AiDialog onClose={closeAi} />}
      {connecting && <ConnectDialog shelf={shelf} onClose={closeConnect} />}
      {LOCAL && books && (
        <p className="muted small lib-foot">
          Highlights, words and reading positions are saved only in this browser.{" "}
          <button className="link" onClick={backup}>
            Save a backup file
          </button>{" "}
          now and then; to bring it to another device, add it there with “+ Add book”.
        </p>
      )}
      {drag && <div className="drop-hint">{LOCAL ? "Drop book files to add them" : "Drop PDFs or EPUBs to add them"}</div>}
    </div>
  );
}

/** The ⋯ button of a book and what it opens. */
function CardMenu({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    addEventListener("pointerdown", down);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointerdown", down);
      removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div className={"card-menu" + (open ? " open" : "")} ref={box}>
      <button className="menu-btn" aria-label={`Options for ${title}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        ⋯
      </button>
      {open && (
        <div className="menu" onClick={(e) => !(e.target as Element).closest(".stay") && setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

/** Search every book in the library at once. */
function LibrarySearch() {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<Awaited<ReturnType<typeof api.searchLibrary>> | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!q.trim()) return setRes(null);
    setBusy(true);
    setRes(await api.searchLibrary(q).catch(() => []));
    setBusy(false);
  };
  return (
    <div className="lib-search">
      <form onSubmit={run}>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            if (!e.target.value) setRes(null);
          }}
          placeholder='Search all your books: a word, a name, or a "phrase"'
        />
        <button className="btn primary" disabled={busy}>
          {busy ? "…" : "Search"}
        </button>
      </form>
      {res && (
        <div className="lib-results">
          {!res.length && <p className="muted">Nothing found in your library.</p>}
          {res.map((g) => (
            <div key={g.book_id} className="lib-group">
              <h4>
                {g.title} <small>{g.hits.length} passages</small>
              </h4>
              {g.hits.map((h) => (
                <a key={h.seq} className="hit" href={`#/book/${g.book_id}/at/${h.chapter}/${h.seq}`}>
                  <b>p. {h.label}</b> <Snippet text={h.snippet} />
                </a>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** "Download for offline" on a book card. */
function OfflineButton({ id, epub }: { id: string; epub?: boolean }) {
  const [info, setInfo] = useState(offlineInfo(id));
  const [prog, setProg] = useState<string | null>(null);
  if (!offlineSupported())
    return (
      <button
        className="muted"
        title="Offline reading needs Marginalia's HTTPS address (free with Tailscale) — see PHONE.md in the project folder"
        onClick={() =>
          alert(
            "Offline reading works when Marginalia is opened over HTTPS (or on this PC at localhost).\n\nSet up the free Tailscale address described in PHONE.md, open Marginalia from that address on your phone, and this button will work.",
          )
        }
      >
        Offline…
      </button>
    );
  const go = async () => {
    const pages = !epub && confirm(
      "Also download the original page images? (Lets 'Original' page view work offline; uses more space.)\n\nOK = text + page images, Cancel = text and figures only.",
    );
    setProg("Starting…");
    try {
      const r = await downloadBook(id, pages, (d, t) => setProg(`Downloading ${Math.round((d / t) * 100)}%`));
      setInfo(offlineInfo(id));
      setProg(r.failed ? `Done, ${r.failed} items missing` : null);
    } catch (e) {
      setProg((e as Error).message);
    }
  };
  if (prog) return <span className="offline-prog">{prog}</span>;
  return (
    <button onClick={go} title={info ? `Downloaded ${new Date(info.at).toLocaleDateString()} — tap to refresh` : "Keep a copy on this device"}>
      {info ? "✓ Offline" : "Download"}
    </button>
  );
}

/** Re-read title/author from the pages and fetch the cover online; or go back to the scanned cover. */
function CoverButton({ book, onDone }: { book: Book; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const online = book.cover_source && book.cover_source !== "page" && book.cover_source !== "epub";
  if (busy) return <span className="offline-prog">Looking up…</span>;
  return (
    <>
      <button
        title="Read the real title and author from the book and find its cover online"
        onClick={async () => {
          setBusy(true);
          try {
            const r = await api.identify(book.id);
            alert(
              `${r.title}${r.author ? ` — ${r.author}` : ""}\n\n` +
                (r.cover ? `Cover found on ${r.cover}.` : "No cover found online; keeping the scanned cover.") +
                (r.online ? `\nMatched on ${r.online.source}.` : "\nNo online match; title and author were read from the book's pages.") +
                (r.note ? `\n\n${r.note}` : ""),
            );
          } catch (e) {
            alert((e as Error).message);
          } finally {
            setBusy(false);
            onDone();
          }
        }}
      >
        Find cover
      </button>
      {online && (
        <button
          title={`Cover from ${book.cover_source}. Use the scanned first page instead`}
          onClick={async () => {
            await api.usePageCover(book.id);
            onDone();
          }}
        >
          Use scanned cover
        </button>
      )}
    </>
  );
}
