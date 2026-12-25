import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  api,
  chapterRead,
  figureUrl,
  pageLabel,
  pageUrl,
  providerLabel,
  type BookDetail,
  type Figure,
  type Provider,
  type Summary,
} from "./api";
import { AiSetup } from "./AiSetup";
import BookImg from "./BookImg";
import Markdown from "./Markdown";
import { LOCAL } from "./mode";
import { dictionaryDownloaded, downloadDictionary } from "./dictionary";
import { offlineSupported, pageWidthFor } from "./offline";
import { LANGUAGES, useSettings, type Theme } from "./settings";

export function Drawer({
  title,
  side = "right",
  wide,
  onClose,
  children,
}: {
  title: string;
  side?: "left" | "right";
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <aside className={`drawer ${side}${wide ? " wide" : ""}`} onClick={(e) => e.stopPropagation()}>
        <header>
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}

const MINOR_RE = /^(cover|main title|title|half title|copyright|contents|table of contents|index|acknowledg)/i;

/** The book's digital table of contents: printed page numbers, progress and a one-line overview. */
export function Contents({
  book,
  current,
  onPick,
  inline,
  onMark,
}: {
  book: BookDetail;
  current: number;
  onPick: (idx: number) => void;
  inline?: boolean;
  onMark?: (idx: number, read: boolean) => void;
}) {
  const cur = useRef<HTMLButtonElement>(null);
  const [overview, setOverview] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!inline) cur.current?.scrollIntoView({ block: "center" });
    api.overview(book.id).then(setOverview).catch(() => {});
  }, [book.id, inline]);
  return (
    <ol className={"toc" + (inline ? " inline" : "")}>
      {book.chapters.map((c, i) => {
        const minor = MINOR_RE.test(c.title);
        const isRead = chapterRead(book, c.idx, current);
        const state = isRead ? "read" : c.idx === current ? "reading" : "";
        return (
          <li key={c.idx} className={minor ? "minor" : ""} style={{ ["--i" as string]: i }}>
            <button
              ref={c.idx === current ? cur : undefined}
              className={c.idx === current ? "on" : ""}
              onClick={(e) => {
                e.stopPropagation();
                onPick(c.idx);
              }}
            >
              <span className="toc-main">
                <span className="toc-title">{c.title}</span>
                {!minor && overview[String(c.idx)] && <span className="toc-sum">{overview[String(c.idx)]}</span>}
              </span>
              <span className="toc-page">
                {pageLabel(book, c.start_page)}
                {state && <em className={"toc-state " + state}>{state === "read" ? "✓" : "●"}</em>}
              </span>
            </button>
            {onMark && !minor && (
              <button
                className={"toc-mark" + (isRead ? " is-read" : "")}
                onClick={(e) => {
                  e.stopPropagation();
                  onMark(c.idx, !isRead);
                }}
                title={isRead ? "Mark as unread" : "Mark as read"}
              >
                {isRead ? "Mark unread" : "Mark read"}
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function SummaryPanel({ bookId, idx, title }: { bookId: string; idx: number; title: string }) {
  const [s, setS] = useState<{ summary: Summary | null; provider: Provider } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [showDetail, setShowDetail] = useState(false);

  useEffect(() => {
    setS(null);
    setErr("");
    api.summary(bookId, idx).then(setS).catch((e) => setErr(e.message));
  }, [bookId, idx]);

  async function generate() {
    setBusy(true);
    setErr("");
    try {
      setS(await api.makeSummary(bookId, idx));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const sum = s?.summary;
  return (
    <div className="summary">
      <div className="summary-title">{title}</div>
      {!s && !err && <p className="muted">Loading…</p>}
      {s && !sum && !busy && (
        <div className="summary-empty">
          <p>No summary for this chapter yet.</p>
          <button className="btn primary" onClick={generate}>
            Generate summary
          </button>
          <p className="muted small">
            {LOCAL && "Sends the chapter to Google’s Gemini. "}For the best quality, ask Claude Code to <em>“enrich”</em> this book
            {LOCAL ? " on the PC." : " — see ENRICH.md."}
          </p>
        </div>
      )}
      {busy && <p className="muted">{LOCAL ? "Summarising… this can take up to a minute." : "Summarising… with the local model this can take a minute or two."}</p>}
      {err && <p className="err-text">{err}</p>}
      {sum && (
        <>
          {sum.short && <p className="lead">{sum.short}</p>}
          {sum._raw && <Markdown text={sum._raw} />}
          {!!sum.key_points?.length && (
            <>
              <h4>Key points</h4>
              <ul>
                {sum.key_points.map((k, i) => (
                  <li key={i}>{k}</li>
                ))}
              </ul>
            </>
          )}
          {!!sum.terms?.length && (
            <>
              <h4>Terms</h4>
              <ul className="terms">
                {sum.terms.map((t, i) => {
                  const [a, ...b] = t.replace(/^\s*term\s*:\s*/i, "").split(":");
                  return (
                    <li key={i}>
                      <b>{a}</b>
                      {b.length ? ":" + b.join(":") : ""}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {!!sum.people?.length && (
            <>
              <h4>People</h4>
              <p>{sum.people.join(" · ")}</p>
            </>
          )}
          {sum.detailed && (
            <>
              <button className="link" onClick={() => setShowDetail((v) => !v)}>
                {showDetail ? "Hide detailed summary" : "Read detailed summary"}
              </button>
              {showDetail && (
                <div className="detail">
                  <Markdown text={sum.detailed} />
                </div>
              )}
            </>
          )}
          <div className={"provider " + s?.provider}>
            {providerLabel(s!.provider)}
            {s?.provider !== "claude" && (
              <button className="link small" onClick={generate} disabled={busy}>
                Regenerate
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function Gallery({ book, onPick }: { book: BookDetail; onPick: (f: Figure) => void }) {
  const bookId = book.id;
  const [figs, setFigs] = useState<Figure[] | null>(null);
  useEffect(() => {
    api.figures(bookId).then(setFigs);
  }, [bookId]);
  if (!figs) return <p className="muted">Loading…</p>;
  if (!figs.length)
    return (
      <p className="muted">
        No pictures were found in this book.
        {!LOCAL && " (Drawn diagrams and pictures inside scanned pages aren’t extracted yet — use page view to see them.)"}
      </p>
    );
  return (
    <div className="gallery">
      {figs.map((f) => (
        <button key={f.id} className="thumb" onClick={() => onPick(f)}>
          <BookImg src={figureUrl(bookId, f.id)} alt={f.caption} loading="lazy" />
          <span className="thumb-cap">
            <b>p. {pageLabel(book, f.page)}</b> {f.caption}
          </span>
        </button>
      ))}
    </div>
  );
}

/** Stores every dictionary shard on this device so word meanings work with no connection. */
function DictionaryDownload() {
  const [at, setAt] = useState(dictionaryDownloaded());
  const [prog, setProg] = useState<[number, number] | null>(null);
  const [msg, setMsg] = useState("");
  if (!offlineSupported()) return null;
  const go = async () => {
    setMsg("");
    setProg([0, 1]);
    try {
      const r = await downloadDictionary((d, t) => setProg([d, t]));
      setAt(dictionaryDownloaded());
      if (r.failed) setMsg(`${r.failed} parts failed — try again`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setProg(null);
    }
  };
  return (
    <>
      <label>Offline dictionary</label>
      <p className="muted small">
        Tapping a word shows its dictionary meaning without AI.{" "}
        {at ? `Saved on this device (${new Date(at).toLocaleDateString()}).` : "Download it (about 7 MB) to use it with no connection."}
      </p>
      <button onClick={go} disabled={!!prog}>
        {prog ? `Downloading… ${Math.round((100 * prog[0]) / prog[1])}%` : at ? "Update dictionary" : "Download dictionary"}
      </button>
      {msg && <p className="err-text small">{msg}</p>}
    </>
  );
}

export function SettingsPanel() {
  const [s, set] = useSettings();
  const [st, setSt] = useState<Awaited<ReturnType<typeof api.status>> | null>(null);
  useEffect(() => {
    api.status().then(setSt).catch(() => {});
  }, []);
  return (
    <div className="settings">
      <label>Page layout</label>
      <div className="seg">
        {(
          [
            ["paged", "One page"],
            ["spread", "Two pages"],
            ["scroll", "Scroll"],
          ] as const
        ).map(([v, name]) => (
          <button key={v} className={s.layout === v ? "on" : ""} onClick={() => set({ layout: v })}>
            {name}
          </button>
        ))}
      </div>
      {s.layout === "spread" && window.innerWidth < 1000 && (
        <p className="muted small">Two pages appear on wider screens; this screen shows one.</p>
      )}
      {s.layout !== "scroll" && (
        <>
          <label>Page turn</label>
          <div className="seg">
            {(
              [
                ["curl", "Page curl"],
                ["slide", "Slide"],
                ["none", "None"],
              ] as const
            ).map(([v, name]) => (
              <button key={v} className={s.pageTurn === v ? "on" : ""} onClick={() => set({ pageTurn: v })}>
                {name}
              </button>
            ))}
          </div>
        </>
      )}
      <label>Theme</label>
      <div className="seg">
        {(["light", "sepia", "dark"] as Theme[]).map((t) => (
          <button key={t} className={s.theme === t ? "on" : ""} onClick={() => set({ theme: t })}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <label>Text size · {s.fontSize}px</label>
      <input type="range" min={14} max={28} value={s.fontSize} onChange={(e) => set({ fontSize: +e.target.value })} />
      <label>Line spacing · {s.lineHeight.toFixed(1)}</label>
      <input type="range" min={1.3} max={2.1} step={0.1} value={s.lineHeight} onChange={(e) => set({ lineHeight: +e.target.value })} />
      <label>Font</label>
      <div className="seg">
        <button className={s.font === "serif" ? "on" : ""} onClick={() => set({ font: "serif" })} style={{ fontFamily: "var(--serif)" }}>
          Serif
        </button>
        <button className={s.font === "sans" ? "on" : ""} onClick={() => set({ font: "sans" })} style={{ fontFamily: "var(--sans)" }}>
          Sans
        </button>
      </div>
      <label>Explain &amp; simplify in</label>
      <select value={s.lang} onChange={(e) => set({ lang: e.target.value })}>
        {LANGUAGES.map((l) => (
          <option key={l}>{l}</option>
        ))}
      </select>
      <label>Translate to</label>
      <select value={s.translateTo} onChange={(e) => set({ translateTo: e.target.value })}>
        {LANGUAGES.filter((l) => l !== "English").map((l) => (
          <option key={l}>{l}</option>
        ))}
      </select>
      <DictionaryDownload />
      <label>AI helpers</label>
      {LOCAL ? (
        <AiSetup />
      ) : st ? (
        <ul className="status">
          <li className={st.gemini.configured ? (st.gemini.rate_limited ? "warn" : "ok") : "off"}>
            Gemini ({st.gemini.model}):{" "}
            {st.gemini.configured ? (st.gemini.rate_limited ? "free limit reached, retrying soon" : "ready") : "no API key — add GEMINI_API_KEY to .env"}
          </li>
          <li className={st.ollama.ok ? "ok" : "off"}>
            Local model ({st.ollama.model}): {st.ollama.ok ? "ready (fallback)" : "not running — start Ollama"}
          </li>
        </ul>
      ) : (
        <p className="muted">Checking…</p>
      )}
    </div>
  );
}

export function PageView({
  book,
  page,
  onPage,
}: {
  book: BookDetail;
  page: number;
  onPage: (p: number) => void;
}) {
  const bookId = book.id;
  const pageCount = book.page_count;
  const [zoom, setZoom] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(1000);
  useEffect(() => {
    const measure = () =>
      setW(pageWidthFor((box.current?.clientWidth || 900) * Math.min(window.devicePixelRatio || 1, 2) * zoom));
    measure();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [zoom]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input,select,textarea")) return;
      if (e.key === "ArrowRight" && page < pageCount) onPage(page + 1);
      if (e.key === "ArrowLeft" && page > 1) onPage(page - 1);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [page, pageCount, onPage]);
  useEffect(() => {
    // warm the next page
    if (page < pageCount) new Image().src = pageUrl(bookId, page + 1, w);
    window.scrollTo({ top: 0 });
  }, [bookId, page, pageCount, w]);

  return (
    <div className="pageview" ref={box}>
      <div className="page-tools">
        <button disabled={page <= 1} onClick={() => onPage(page - 1)}>
          ‹ Prev
        </button>
        <span>
          PDF page{" "}
          <input
            type="number"
            min={1}
            max={pageCount}
            value={page}
            onChange={(e) => {
              const v = Math.max(1, Math.min(pageCount, +e.target.value || 1));
              onPage(v);
            }}
          />{" "}
          / {pageCount}
          {book.page_labels?.[page - 1] && <em className="muted small"> · book page {book.page_labels[page - 1]}</em>}
        </span>
        <button disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
          Next ›
        </button>
        <span className="zoom">
          <button onClick={() => setZoom((z) => Math.max(1, z - 0.5))} disabled={zoom <= 1}>
            −
          </button>
          <button onClick={() => setZoom((z) => Math.min(3, z + 0.5))} disabled={zoom >= 3}>
            +
          </button>
        </span>
      </div>
      <div className="page-scroll">
        <img
          key={page}
          className="page-img"
          src={pageUrl(bookId, page, w)}
          alt={`Page ${page}`}
          style={{ width: `${zoom * 100}%`, maxWidth: zoom === 1 ? 760 : "none" }}
        />
      </div>
    </div>
  );
}
