import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { notesFile, saveFile } from "./local/api";
import { LOCAL } from "./mode";
import {
  api,
  providerLabel,
  type AskResult,
  type BookDetail,
  entityKey,
  type Figure,
  type Links,
  type Highlight,
  type Knowledge,
  type Passage,
  type Person,
  type Provider,
  type Recap,
  type Term,
  type TimelineEvent,
} from "./api";
import MapView from "./MapView";
import Markdown from "./Markdown";
import { Gallery, SummaryPanel } from "./Panels";

export type ExploreTab = "recap" | "summary" | "notes" | "people" | "timeline" | "terms" | "places" | "figures";
type Jump = (chapter: number, seq: number | null) => void;

function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = (nv: T) => {
    setV(nv);
    try {
      localStorage.setItem(key, JSON.stringify(nv));
    } catch {
      /* ignore */
    }
  };
  return [v, set];
}

/** Snippet with [[highlight]] markers from the search index. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\[\[[^\]]*\]\])/g);
  return (
    <>
      {parts.map((p, i) => (p.startsWith("[[") ? <mark key={i}>{p.slice(2, -2)}</mark> : <span key={i}>{p}</span>))}
    </>
  );
}

function SpoilerToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="spoiler">
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
      Only what I've read
    </label>
  );
}

const shortTitle = (book: BookDetail, idx: number) => {
  const t = book.chapters[idx]?.title || "";
  const m = t.match(/^(\d+)\./);
  return m ? `Ch. ${m[1]}` : t.length > 18 ? t.slice(0, 16) + "…" : t;
};

/** "Also in" chips: the same person / term / place in your other books. */
let linksCache: Promise<Links> | null = null;
function useLinks() {
  const [links, setLinks] = useState<Links | null>(null);
  useEffect(() => {
    if (LOCAL || !linksCache) linksCache = api.links().catch(() => ({ people: {}, glossary: {}, places: {} }) as Links);
    linksCache.then(setLinks);
  }, []);
  return links;
}

function AlsoIn({ links, kind, name, bookId }: { links: Links | null; kind: keyof Links; name: string; bookId: string }) {
  const others = (links?.[kind]?.[entityKey(name)] || []).filter((l) => l.book_id !== bookId);
  if (!others.length) return null;
  return (
    <span className="also-in">
      Also in:{" "}
      {others.map((o) => (
        <a
          key={o.book_id}
          href={`#/book/${o.book_id}/at/${o.chapter ?? 0}/${o.seq ?? 0}`}
          onClick={(e) => e.stopPropagation()}
          title={o.label ? `page ${o.label}` : undefined}
        >
          {o.title}
          {o.label ? `, p. ${o.label}` : ""}
        </a>
      ))}
    </span>
  );
}

// ====================================================================== Explore panel

export function ExplorePanel({
  book,
  chapterIdx,
  posSeq,
  tab,
  setTab,
  onJump,
  onHighlightsChanged,
}: {
  book: BookDetail;
  chapterIdx: number;
  posSeq: number;
  tab: ExploreTab;
  setTab: (t: ExploreTab) => void;
  onJump: Jump;
  onHighlightsChanged?: () => void;
}) {
  const [know, setKnow] = useState<Knowledge | null>(null);
  const [safe, setSafe] = useStored("marginalia.spoilerSafe", false);
  const needsKnowledge = tab === "people" || tab === "timeline" || tab === "terms" || tab === "places";

  useEffect(() => {
    if (!needsKnowledge || (know && !know.job)) return;
    let live = true;
    let t = 0;
    const load = () =>
      api.knowledge(book.id).then((k) => {
        if (!live) return;
        setKnow(k);
        if (k.job && !k.job.error) t = window.setTimeout(load, 2500);
      });
    load();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [book.id, needsKnowledge, know?.job?.done]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs: [ExploreTab, string][] = [
    ["recap", "Recap"],
    ["summary", "Summary"],
    ["notes", "Notes"],
    ["people", "People"],
    ["timeline", "Timeline"],
    ["terms", "Terms"],
    ["places", "Map"],
    ["figures", "Figures"],
  ];

  const build = async () => {
    await api.buildKnowledge(book.id);
    setKnow({ data: null, provider: null, job: { done: 0, total: 0, error: "" } });
  };

  let body: ReactNode = null;
  if (tab === "recap") body = <RecapView book={book} onContinue={() => onJump(book.pos_chapter, posSeq)} />;
  else if (tab === "summary") body = <SummaryPanel bookId={book.id} idx={chapterIdx} title={book.chapters[chapterIdx]?.title || ""} />;
  else if (tab === "notes") body = <NotesView book={book} onJump={onJump} onChanged={onHighlightsChanged} />;
  else if (tab === "figures") body = <Gallery book={book} onPick={(f: Figure) => onJump(f.chapter_idx, f.seq)} />;
  else if (!know) body = <p className="muted">Loading…</p>;
  else if (!know.data)
    body = (
      <div className="summary-empty">
        {know.job && !know.job.error ? (
          <>
            <p>
              Reading the book for people, dates and terms… {know.job.done}/{know.job.total || "?"} chapters
            </p>
            <div className="bar wide">
              <span style={{ width: `${know.job.total ? (know.job.done / know.job.total) * 100 : 5}%` }} />
            </div>
          </>
        ) : (
          <>
            <p>No people, timeline or terms for this book yet.</p>
            {know.job?.error && <p className="err-text">{know.job.error}</p>}
            <button className="btn primary" onClick={build}>
              Build them with AI
            </button>
            <p className="muted small">
              {LOCAL ? "Sends the whole book to Google’s Gemini, chapter by chapter. Keep this page open meanwhile." : "Reads each chapter with Gemini (free)."} For the best quality, ask Claude Code to <em>“enrich”</em> the book.
            </p>
          </>
        )}
      </div>
    );
  else {
    const maxCh = safe ? chapterIdx : Infinity;
    if (tab === "people") body = <PeopleView book={book} people={know.data.people} maxCh={maxCh} upto={safe ? posSeq : undefined} onJump={onJump} />;
    if (tab === "timeline") body = <TimelineView book={book} events={know.data.timeline} maxCh={maxCh} onJump={onJump} />;
    if (tab === "terms") body = <TermsView book={book} terms={know.data.glossary} maxCh={maxCh} onJump={onJump} />;
    if (tab === "places")
      body = know.data.places?.length ? (
        <MapView
          book={book}
          places={know.data.places.filter((p) => Math.min(...p.chapters) <= maxCh)}
          onJump={onJump}
          alsoIn={(name) => <PlaceAlsoIn name={name} bookId={book.id} />}
        />
      ) : (
        <p className="muted">No places for this book yet. Rebuild with AI, or ask Claude Code to enrich it with places.</p>
      );
  }

  return (
    <div className="explore">
      <div className="explore-tabs" role="tablist">
        {tabs.map(([t, name]) => (
          <button key={t} role="tab" className={t === tab ? "on" : ""} onClick={() => setTab(t)}>
            {name}
          </button>
        ))}
      </div>
      {needsKnowledge && know?.data && (
        <div className="explore-bar">
          <SpoilerToggle value={safe} onChange={setSafe} />
          <span className={"provider " + know.provider}>{providerLabel(know.provider)}</span>
        </div>
      )}
      <div className="explore-body">{body}</div>
    </div>
  );
}

// ---------------------------------------------------------------- people

function PeopleView({
  book,
  people,
  maxCh,
  upto,
  onJump,
}: {
  book: BookDetail;
  people: Person[];
  maxCh: number;
  upto?: number;
  onJump: Jump;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [hits, setHits] = useState<Passage[] | null>(null);
  const links = useLinks();
  const list = people
    .filter((p) => Math.min(...p.chapters) <= maxCh)
    .filter((p) => !q || (p.name + " " + p.description).toLowerCase().includes(q.toLowerCase()));

  const toggle = (p: Person) => {
    if (open === p.name) return setOpen(null);
    setOpen(p.name);
    setHits(null);
    api.mentions(book.id, p.name, upto).then(setHits).catch(() => setHits([]));
  };

  return (
    <>
      <input className="filter" placeholder={`Search ${people.length} people…`} value={q} onChange={(e) => setQ(e.target.value)} />
      <ul className="people">
        {list.map((p) => (
          <li key={p.name} className={open === p.name ? "open" : ""}>
            <button className="person" onClick={() => toggle(p)}>
              <span className="avatar">{p.name.replace(/^(St|Dr|Sir|Swami|Guru|Chhatrapati)\.? /, "")[0]}</span>
              <span className="person-main">
                <b>{p.name}</b>
                <span>{p.description}</span>
                <span className="chips">
                  {p.chapters
                    .filter((c) => c <= maxCh)
                    .map((c) => (
                      <em key={c}>{shortTitle(book, c)}</em>
                    ))}
                  {p.mention_count ? <small>{p.mention_count} pages</small> : null}
                </span>
                <AlsoIn links={links} kind="people" name={p.name} bookId={book.id} />
              </span>
            </button>
            {open === p.name && (
              <div className="mentions">
                {!hits && <p className="muted small">Finding mentions…</p>}
                {hits && !hits.length && <p className="muted small">No mentions found in the text.</p>}
                {hits?.map((h) => (
                  <button key={h.seq} className="hit" onClick={() => onJump(h.chapter, h.seq)}>
                    <b>p. {h.label}</b> <Snippet text={h.snippet} />
                  </button>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
      {!list.length && <p className="muted">Nobody matches{maxCh !== Infinity ? " in what you've read so far" : ""}.</p>}
    </>
  );
}

// ---------------------------------------------------------------- timeline

function TimelineView({
  book,
  events,
  maxCh,
  onJump,
}: {
  book: BookDetail;
  events: TimelineEvent[];
  maxCh: number;
  onJump: Jump;
}) {
  const [order, setOrder] = useStored<"date" | "book">("marginalia.timelineOrder", "date");
  const list = useMemo(() => {
    const l = events.filter((e) => e.chapter <= maxCh);
    return order === "date"
      ? [...l].sort((a, b) => a.year - b.year)
      : [...l].sort((a, b) => a.chapter - b.chapter || (a.seq ?? 0) - (b.seq ?? 0));
  }, [events, maxCh, order]);

  let lastGroup = "";
  return (
    <>
      <div className="seg small-seg">
        <button className={order === "date" ? "on" : ""} onClick={() => setOrder("date")}>
          By date
        </button>
        <button className={order === "book" ? "on" : ""} onClick={() => setOrder("book")}>
          As told in the book
        </button>
      </div>
      <ol className="timeline">
        {list.map((e, i) => {
          const group =
            order === "date"
              ? e.year < 1800
                ? `${Math.floor(e.year / 100) + 1}th century`
                : `${Math.floor(e.year / 10) * 10}s`
              : book.chapters[e.chapter]?.title || "";
          const header = group !== lastGroup ? group : null;
          lastGroup = group;
          return (
            <li key={i}>
              {header && <div className="tl-group">{header}</div>}
              <button className="tl-item" onClick={() => onJump(e.chapter, e.seq ?? null)}>
                <span className="tl-date">{e.date}</span>
                <span className="tl-event">{e.event}</span>
                <span className="tl-meta">
                  {e.label ? `p. ${e.label} · ` : ""}
                  {shortTitle(book, e.chapter)}
                  {e.note && <em> · {e.note}</em>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      {!list.length && <p className="muted">No dated events{maxCh !== Infinity ? " in what you've read so far" : ""}.</p>}
    </>
  );
}

// ---------------------------------------------------------------- terms

function TermsView({ book, terms, maxCh, onJump }: { book: BookDetail; terms: Term[]; maxCh: number; onJump: Jump }) {
  const [q, setQ] = useState("");
  const links = useLinks();
  const list = terms
    .filter((t) => t.chapter <= maxCh)
    .filter((t) => !q || (t.term + " " + t.definition).toLowerCase().includes(q.toLowerCase()));
  let letter = "";
  return (
    <>
      <input className="filter" placeholder={`Search ${terms.length} terms…`} value={q} onChange={(e) => setQ(e.target.value)} />
      <dl className="glossary">
        {list.map((t) => {
          const l = t.term[0].toUpperCase();
          const head = l !== letter ? l : null;
          letter = l;
          return (
            <div key={t.term}>
              {head && <div className="gl-letter">{head}</div>}
              <dt>{t.term}</dt>
              <dd>
                {t.definition}{" "}
                <button className="link small" onClick={() => onJump(t.seq_chapter ?? t.chapter, t.seq ?? null)}>
                  {t.label ? `p. ${t.label}` : shortTitle(book, t.chapter)} ›
                </button>
                <AlsoIn links={links} kind="glossary" name={t.term} bookId={book.id} />
              </dd>
            </div>
          );
        })}
      </dl>
    </>
  );
}

// ---------------------------------------------------------------- recap

const timeAgo = (iso: string | null) => {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso.replace(" ", "T") + "Z").getTime();
  const h = ms / 3.6e6;
  if (h < 1) return "a few minutes ago";
  if (h < 24) return `${Math.round(h)} hour${Math.round(h) === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return d < 14 ? `${d} day${d === 1 ? "" : "s"} ago` : `${Math.round(d / 7)} weeks ago`;
};

export function RecapView({ book, onContinue, welcome }: { book: BookDetail; onContinue: () => void; welcome?: boolean }) {
  const [r, setR] = useState<Recap | null>(null);
  const [ai, setAi] = useState<{ text: string; provider: Provider } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    api.recap(book.id).then(setR).catch((e) => setErr(e.message));
  }, [book.id]);

  const make = async () => {
    setBusy(true);
    setErr("");
    try {
      const x = await api.aiRecap(book.id);
      setAi({ text: x.recap, provider: x.provider });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!r) return <p className="muted">{err || "Loading…"}</p>;
  return (
    <div className="recap">
      {welcome && <h3 className="recap-hello">Welcome back{r.last_read_at ? ` — you last read ${timeAgo(r.last_read_at)}` : ""}</h3>}
      {r.chapter && (
        <p className="recap-where">
          You were reading <b>{r.chapter.title}</b>, page {r.page_label}.
        </p>
      )}
      {!!r.previous.length && (
        <>
          <h4>Before that</h4>
          <ul className="recap-prev">
            {r.previous.map((c) => (
              <li key={c.idx}>
                <b>{c.title}</b>
                {c.short && <span> — {c.short}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {r.chapter?.short && (
        <>
          <h4>This chapter is about</h4>
          <p>{r.chapter.short}</p>
        </>
      )}
      {!!r.last_paragraphs.length && (
        <>
          <h4>Where you stopped</h4>
          <blockquote className="recap-last">{r.last_paragraphs.join(" ").slice(-600)}</blockquote>
        </>
      )}
      {ai ? (
        <div className="recap-ai">
          <h4>Previously…</h4>
          <Markdown text={ai.text} />
          <div className={"provider " + ai.provider}>{providerLabel(ai.provider)}</div>
        </div>
      ) : (
        <button className="btn" onClick={make} disabled={busy}>
          {busy ? "Writing a recap…" : "✦ Recap what I've read so far"}
        </button>
      )}
      {err && <p className="err-text">{err}</p>}
      <div className="recap-actions">
        <button className="btn primary" onClick={onContinue}>
          Continue reading
        </button>
      </div>
    </div>
  );
}

// ====================================================================== Ask & search

type Turn = { q: string; res?: AskResult; err?: string; safe: boolean };

export function AskPanel({ book, posSeq, onJump }: { book: BookDetail; posSeq: number; onJump: Jump }) {
  const [mode, setMode] = useStored<"ask" | "search">("marginalia.askMode", "ask");
  const [safe, setSafe] = useStored("marginalia.spoilerSafe", false);
  const [q, setQ] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [results, setResults] = useState<Passage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, [mode]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [turns]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const question = q.trim();
    if (!question || busy) return;
    setBusy(true);
    if (mode === "search") {
      try {
        setResults(await api.search(book.id, question, safe ? posSeq : undefined));
      } catch {
        setResults([]);
      }
      setBusy(false);
      return;
    }
    setQ("");
    const turn: Turn = { q: question, safe };
    setTurns((t) => [...t, turn]);
    try {
      turn.res = await api.ask(book.id, question, safe ? posSeq : undefined);
    } catch (err) {
      turn.err = (err as Error).message;
    }
    setTurns((t) => [...t.slice(0, -1), { ...turn }]);
    setBusy(false);
  };

  const suggestions = [
    "What is the main argument of this book?",
    "Who is mentioned most, and why?",
    "Explain this chapter in simple words",
  ];

  return (
    <div className="ask">
      <div className="ask-top">
        <div className="seg small-seg">
          <button className={mode === "ask" ? "on" : ""} onClick={() => setMode("ask")}>
            Ask the book
          </button>
          <button className={mode === "search" ? "on" : ""} onClick={() => setMode("search")}>
            Search words
          </button>
        </div>
        <SpoilerToggle value={safe} onChange={setSafe} />
      </div>

      <div className="ask-body">
        {mode === "ask" && !turns.length && (
          <div className="ask-empty">
            <p className="muted">Ask anything about this book. Answers quote the pages they come from.</p>
            {suggestions.map((s) => (
              <button key={s} className="suggest" onClick={() => setQ(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
        {mode === "ask" &&
          turns.map((t, i) => (
            <div className="turn-qa" key={i}>
              <div className="q">{t.q}</div>
              {!t.res && !t.err && <p className="muted">Reading the relevant pages…</p>}
              {t.err && <p className="err-text">{t.err}</p>}
              {t.res && (
                <div className="a">
                  <Markdown
                    text={t.res.answer}
                    onCite={(n) => {
                      const p = t.res!.passages.find((x) => x.id === n);
                      return p ? (
                        <button className="cite" title={`Page ${p.label}`} onClick={() => onJump(p.chapter, p.seq)}>
                          p.{p.label}
                        </button>
                      ) : (
                        <sup>[{n}]</sup>
                      );
                    }}
                  />
                  {t.res.passages.some((p) => p.cited) && (
                    <details className="sources">
                      <summary>Sources</summary>
                      {t.res.passages
                        .filter((p) => p.cited)
                        .map((p) => (
                          <button key={p.seq} className="hit" onClick={() => onJump(p.chapter, p.seq)}>
                            <b>p. {p.label}</b> <Snippet text={p.snippet} />
                          </button>
                        ))}
                    </details>
                  )}
                  <div className={"provider " + t.res.provider}>
                    {providerLabel(t.res.provider)}
                    {t.safe ? " · only pages you've read" : ""}
                  </div>
                </div>
              )}
            </div>
          ))}
        {mode === "search" && results && (
          <div className="results">
            <p className="muted small">
              {results.length ? `${results.length} passages` : "Nothing found. Try other words, or put a phrase in \"quotes\"."}
            </p>
            {results.map((p) => (
              <button key={p.seq} className="hit" onClick={() => onJump(p.chapter, p.seq)}>
                <b>
                  p. {p.label} · {shortTitle(book, p.chapter)}
                </b>{" "}
                <Snippet text={p.snippet} />
              </button>
            ))}
          </div>
        )}
        <div ref={end} />
      </div>

      <form className="ask-input" onSubmit={submit}>
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={mode === "ask" ? "Ask a question…" : 'Search words or a "phrase"…'}
        />
        <button className="btn primary" disabled={busy || !q.trim()}>
          {busy ? "…" : mode === "ask" ? "Ask" : "Search"}
        </button>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- highlights & notes

function NotesView({ book, onJump, onChanged }: { book: BookDetail; onJump: Jump; onChanged?: () => void }) {
  const [hls, setHls] = useState<Highlight[] | null>(null);
  const [onlyNotes, setOnlyNotes] = useState(false);
  const reload = () => api.highlights(book.id).then(setHls).catch(() => setHls([]));
  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);
  const after = async (p: Promise<unknown>) => {
    await p.catch(() => {});
    await reload();
    onChanged?.(); // refresh the marks in the text
  };
  const remove = (h: Highlight) => {
    const what = h.note ? "this highlight and its note" : "this highlight";
    if (confirm(`Delete ${what}?\n\n“${h.text.slice(0, 120)}${h.text.length > 120 ? "…" : ""}”`))
      after(api.deleteHighlight(h.id));
  };
  const removeNote = (h: Highlight) => {
    if (confirm("Remove the note? The highlight stays.")) after(api.editHighlight(h.id, { note: "" }));
  };
  const removeAll = () => {
    const n = hls?.length || 0;
    if (n && confirm(`Delete all ${n} highlights and notes in this book? This cannot be undone.`))
      after(Promise.all((hls || []).map((h) => api.deleteHighlight(h.id))));
  };
  if (!hls) return <p className="muted">Loading…</p>;
  if (!hls.length)
    return (
      <div className="summary-empty">
        <p>No highlights yet.</p>
        <p className="muted small">Select text while reading, then tap a colour dot to highlight it or “Note” to add a note.</p>
      </div>
    );
  const list = hls.filter((h) => !onlyNotes || h.note);
  let lastCh = -1;
  return (
    <>
      <div className="explore-bar">
        <label className="spoiler">
          <input type="checkbox" checked={onlyNotes} onChange={(e) => setOnlyNotes(e.target.checked)} />
          Only with notes
        </label>
        <span className="notes-actions">
          {LOCAL ? (
            <button className="btn" onClick={() => notesFile(book.id).then((f) => saveFile(f.name, f.blob)).catch((e) => alert(e.message))}>
              ⤓ Export
            </button>
          ) : (
            <a className="btn" href={`/api/books/${book.id}/notes.md`} download>
              ⤓ Export
            </a>
          )}
          <button className="link small danger" onClick={removeAll}>
            Delete all
          </button>
        </span>
      </div>
      <div className="notes-list">
        {list.map((h) => {
          const head = h.chapter_idx !== lastCh ? book.chapters[h.chapter_idx]?.title : null;
          lastCh = h.chapter_idx;
          return (
            <div key={h.id}>
              {head && <h4 className="notes-ch">{head}</h4>}
              <div className={"note-item hl-" + h.color}>
                <button className="note-jump" onClick={() => onJump(h.chapter_idx, h.seq)} title="Go to this passage">
                  <span className="note-quote">{h.text}</span>
                  {h.note && <span className="note-text">{h.note}</span>}
                </button>
                <div className="note-actions">
                  <button className="link small" onClick={() => onJump(h.chapter_idx, h.seq)}>
                    p. {h.label} ›
                  </button>
                  <span className="note-tools">
                    {h.note && (
                      <button className="link small" onClick={() => removeNote(h)}>
                        Remove note
                      </button>
                    )}
                    <button className="link small danger" onClick={() => remove(h)} aria-label="Delete highlight">
                      Delete
                    </button>
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function PlaceAlsoIn({ name, bookId }: { name: string; bookId: string }) {
  const links = useLinks();
  return <AlsoIn links={links} kind="places" name={name} bookId={bookId} />;
}
