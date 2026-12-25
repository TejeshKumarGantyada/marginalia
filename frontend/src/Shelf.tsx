import { useCallback, useEffect, useRef, useState } from "react";
import type { Book } from "./api";
import BookImg from "./BookImg";
import {
  connect, connection, disconnect, download, parseConnection, refreshLibrary, remoteCover, savedLibrary, setupCode,
  type RemoteBook,
} from "./local/github";

/** State of the books in the reader's private GitHub repo; downloads run one after another. */
export function useShelf(onAdded: () => void) {
  const [list, setList] = useState<RemoteBook[]>(savedLibrary);
  const [connected, setConnected] = useState(() => !!connection());
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<Record<string, number | string>>({}); // 0–1, or what went wrong
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(new Set<string>());

  const refresh = useCallback(() => {
    if (!connection()) return;
    refreshLibrary()
      .then((l) => {
        setList(l);
        setError("");
      })
      .catch((e) => navigator.onLine && setError((e as Error).message)); // offline: the saved list is fine
  }, []);
  useEffect(refresh, [refresh]);

  const start = (b: RemoteBook) => {
    if (waiting.current.has(b.id)) return;
    waiting.current.add(b.id);
    const set = (v?: number | string) =>
      setProgress((p) => {
        const { [b.id]: _, ...rest } = p;
        return v === undefined ? rest : { ...rest, [b.id]: v };
      });
    set(0);
    queue.current = queue.current.then(async () => {
      let shown = 0;
      try {
        await download(b, (x) => {
          if (x - shown > 0.01) set((shown = x));
        });
        set();
        onAdded();
      } catch (e) {
        set((e as Error).message);
      } finally {
        waiting.current.delete(b.id);
      }
    });
  };
  return {
    list, connected, error, progress, start, refresh,
    onConnected: (l: RemoteBook[]) => {
      setList(l);
      setConnected(true);
      setError("");
    },
    onDisconnected: () => {
      disconnect();
      setList([]);
      setConnected(false);
      setError("");
    },
  };
}
export type Shelf = ReturnType<typeof useShelf>;

const mb = (n: number) => (n < 950_000 ? `${Math.max(1, Math.round(n / 1000))} KB` : `${(n / 1e6).toFixed(n < 9.95e6 ? 1 : 0)} MB`);

/** The repo's book for one on this device, when the repo has a different version of it. */
export const updateFor = (shelf: Shelf, b: Book) => shelf.list.find((r) => r.id === b.id && !!r.hash && r.hash !== b.hash);

export function DownloadButton({ shelf, book, label }: { shelf: Shelf; book: RemoteBook; label: string }) {
  const p = shelf.progress[book.id];
  if (typeof p === "number") return <span className="offline-prog">{p ? `Downloading ${Math.round(p * 100)}%` : "Waiting…"}</span>;
  return (
    <button className="get-book" title={mb(book.size)} onClick={() => shelf.start(book)}>
      {p ? "Try again" : label}
    </button>
  );
}

const missing = (shelf: Shelf, have: Set<string>) => (shelf.connected ? shelf.list.filter((b) => !have.has(b.id)) : []);

export function DownloadAll({ shelf, have }: { shelf: Shelf; have: Set<string> }) {
  const rest = missing(shelf, have);
  if (rest.length < 2 || rest.every((b) => typeof shelf.progress[b.id] === "number")) return null;
  return (
    <button className="link" onClick={() => rest.forEach(shelf.start)}>
      ↓ Download {rest.length === shelf.list.length ? "all" : `the other ${rest.length}`} · {mb(rest.reduce((n, b) => n + b.size, 0))}
    </button>
  );
}

export function ShelfError({ shelf }: { shelf: Shelf }) {
  if (!shelf.error) return null;
  return (
    <p className="err-text">
      {shelf.error}{" "}
      <button className="link" onClick={shelf.refresh}>
        Try again
      </button>
    </p>
  );
}

/** Books that are in the repo but not on this device, on the same shelf as the others. */
export function RemoteCards({ shelf, have, from }: { shelf: Shelf; have: Set<string>; from: number }) {
  return missing(shelf, have).map((b, i) => <RemoteCard key={b.id} shelf={shelf} b={b} i={from + i} />);
}

function RemoteCard({ shelf, b, i }: { shelf: Shelf; b: RemoteBook; i: number }) {
  const [cover, setCover] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    remoteCover(b).then((u) => live && setCover(u)).catch(() => {});
    return () => {
      live = false;
    };
  }, [b.id, b.hash]); // eslint-disable-line react-hooks/exhaustive-deps
  const p = shelf.progress[b.id];
  return (
    <div className="card remote-card" style={{ ["--i" as string]: i }}>
      <button className="cover" onClick={() => shelf.start(b)} aria-label={`Download ${b.title}, ${mb(b.size)}`} title="Tap to download to this device">
        {cover ? <BookImg src={cover} alt="" /> : <span className="cover-title">{b.title}</span>}
        {typeof p !== "number" && <span className="get-badge">↓ {mb(b.size)}</span>}
        {typeof p === "number" && (
          <div className="cover-overlay">
            <div className="ring" style={{ ["--p" as string]: `${Math.round(p * 100)}` }}>
              {p ? `${Math.round(p * 100)}%` : "…"}
            </div>
          </div>
        )}
      </button>
      <div className="card-body">
        <div className="card-title" title={b.title}>
          {b.title}
        </div>
        {b.author && <div className="card-author">{b.author}</div>}
        {typeof p === "string" && (
          <small className="err-text">
            {p}{" "}
            <button className="link small" onClick={() => shelf.start(b)}>
              Try again
            </button>
          </small>
        )}
      </div>
    </div>
  );
}

/** Connect / manage the private repo. */
export function ConnectDialog({ shelf, onClose }: { shelf: Shelf; onClose: () => void }) {
  const [where, setWhere] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const c = shelf.connected ? connection() : null;
  const isCode = where.trim().startsWith("marginalia1.");

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      shelf.onConnected(await connect(parseConnection(where, token)));
      onClose();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    const code = setupCode(c!);
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      prompt("Copy this setup code:", code);
    }
  };

  return (
    <div className="scrim centered" onClick={onClose}>
      <div className="welcome connect" role="dialog" aria-label="GitHub library" onClick={(e) => e.stopPropagation()}>
        <h3>Your GitHub library</h3>
        {c ? (
          <>
            <p>
              Connected to <b>{c.repo}</b>, {shelf.list.length} books.
            </p>
            <p className="muted small">
              To set up another device, copy the setup code and paste it there. It contains your GitHub key, and your Gemini key if you added one, so treat it like a password.
            </p>
            <div className="connect-actions">
              <button className="btn primary" onClick={copy}>
                {copied ? "Copied ✓" : "Copy setup code"}
              </button>
              <button
                className="btn"
                onClick={() => confirm("Disconnect and forget the key on this device? Downloaded books stay.") && shelf.onDisconnected()}
              >
                Disconnect
              </button>
              <button className="btn" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={submit}>
            <label htmlFor="gh-repo">Private repo, or a setup code from your other device</label>
            <input
              id="gh-repo" value={where} onChange={(e) => setWhere(e.target.value)} placeholder="yourname/marginalia-books"
              autoFocus autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off"
            />
            {!isCode && (
              <>
                <label htmlFor="gh-key">GitHub key (read-only)</label>
                <input
                  id="gh-key" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="github_pat_…"
                  autoComplete="off"
                />
              </>
            )}
            <p className="muted small">The key is saved in this browser and sent only to GitHub.</p>
            {err && <p className="err-text">{err}</p>}
            <div className="connect-actions">
              <button className="btn primary" disabled={busy || !where.trim() || (!isCode && !token.trim())}>
                {busy ? "Checking…" : "Connect"}
              </button>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
