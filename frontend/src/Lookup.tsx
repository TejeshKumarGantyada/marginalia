import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, providerLabel, type Definition, type Highlight, type HlColor, type Provider } from "./api";
import { lookup as dictLookup, type Entry } from "./dictionary";
import Markdown from "./Markdown";
import { LANGUAGES, useSettings } from "./settings";

export type Anchor = { top: number; left: number; bottom: number; right: number };

export type Lookup =
  | {
      kind: "word";
      word: string;
      sentence: string;
      paragraph: string;
      anchor: Anchor;
      seq?: number;
      page?: number;
      chapter?: number;
    }
  | { kind: "text"; mode: Mode; text: string; paragraph: string; anchor: Anchor };

export type Mode = "simplify" | "explain" | "translate";

const isNarrow = () => window.innerWidth < 720;

/** Floating card near the anchor on wide screens, bottom sheet on phones. */
export function Popover({ anchor, onClose, children }: { anchor: Anchor; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const narrow = isNarrow();

  useLayoutEffect(() => {
    if (narrow || !ref.current) return;
    const el = ref.current;
    const place = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const gap = 10;
      let top = anchor.bottom + gap;
      if (top + h > window.innerHeight - 12 && anchor.top - gap - h > 12) top = anchor.top - gap - h;
      top = Math.max(12, Math.min(top, window.innerHeight - h - 12));
      const left = Math.max(12, Math.min((anchor.left + anchor.right) / 2 - w / 2, window.innerWidth - w - 12));
      setPos((p) => (p && Math.abs(p.top - top) < 1 && Math.abs(p.left - left) < 1 ? p : { top, left }));
    };
    place();
    // re-place when the content grows (answer arrives)
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [anchor, narrow]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    addEventListener("keydown", key);
    const t = setTimeout(() => addEventListener("pointerdown", down), 0);
    return () => {
      removeEventListener("keydown", key);
      removeEventListener("pointerdown", down);
      clearTimeout(t);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className={"popover" + (narrow ? " sheet" : "")}
      style={narrow ? undefined : { top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
      role="dialog"
    >
      {narrow && <div className="sheet-grip" onClick={onClose} />}
      <button className="pop-close" onClick={onClose} aria-label="Close">
        ×
      </button>
      {children}
    </div>
  );
}

function ProviderTag({ provider, cached }: { provider: Provider; cached?: boolean }) {
  if (!provider) return null;
  return (
    <div className={"provider " + provider}>
      {providerLabel(provider)}
      {cached ? " · saved" : ""}
    </div>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div className="loading">
      <span className="dots">
        <i />
        <i />
        <i />
      </span>
      {label}
    </div>
  );
}

export function WordCard({
  bookId,
  l,
  onExplain,
}: {
  bookId: string;
  l: Extract<Lookup, { kind: "word" }>;
  onExplain: (mode: Mode, text: string) => void;
}) {
  // tapping a word never calls an AI: it shows a saved answer if there is one; "Get meaning" asks Gemini
  const [data, setData] = useState<{ d: Definition; provider: Provider; cached: boolean } | null>(null);
  const [state, setState] = useState<"checking" | "idle" | "loading">("checking");
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [dict, setDict] = useState<Entry | null | undefined>(undefined); // undefined = still looking
  const [allSenses, setAllSenses] = useState(false);

  useEffect(() => {
    let live = true;
    setDict(undefined);
    setAllSenses(false);
    dictLookup(l.word)
      .then((e) => live && setDict(e))
      .catch(() => live && setDict(null));
    return () => {
      live = false;
    };
  }, [l.word]);

  useEffect(() => {
    let live = true;
    setData(null);
    setErr("");
    setState("checking");
    api
      .define(bookId, l.word, l.sentence, l.paragraph, false, true)
      .then((r) => {
        if (!live) return;
        if (r.result) setData({ d: r.result, provider: r.provider, cached: true });
        setState("idle");
      })
      .catch(() => live && setState("idle"));
    api
      .checkWord(bookId, l.word)
      .then((r) => live && setSaved(r.id))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [bookId, l.word, l.sentence, l.paragraph]);

  const getMeaning = async (refresh: boolean) => {
    setState("loading");
    setErr("");
    try {
      const r = await api.define(bookId, l.word, l.sentence, l.paragraph, refresh);
      setData({ d: r.result!, provider: r.provider, cached: r.cached });
      if (saved !== null) saveWord(r.result!); // keep the saved card's meaning up to date
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setState("idle");
    }
  };

  const saveWord = async (d: Definition | undefined = data?.d) => {
    setSaving(true);
    try {
      const x = await api.saveWord({
        book_id: bookId,
        word: d?.word || l.word,
        base_form: d?.base_form || (dict && dict.base !== dict.word ? dict.base : ""),
        part_of_speech: d?.part_of_speech || dict?.senses[0]?.pos || "",
        meaning: d?.meaning_in_context || d?._raw || dict?.senses[0]?.gloss || "",
        general: d?.general_meaning || (d && dict?.senses[0]?.gloss) || "",
        note: d?.note || "",
        sentence: l.sentence,
        chapter: l.chapter,
        seq: l.seq,
        page: l.page,
      });
      setSaved(x.id);
    } finally {
      setSaving(false);
    }
  };

  const unsave = () => {
    if (saved !== null) api.deleteWord(saved).catch(() => {});
    setSaved(null);
  };

  const d = data?.d;
  const pos = d?.part_of_speech || (!d && dict?.senses[0]?.pos) || "";
  const base = d?.base_form || (dict && dict.base !== dict.word ? dict.base : "");
  return (
    <div className="card-word">
      <div className="word-head">
        <span className="word">{d?.word || l.word}</span>
        {pos && <span className="pos">{pos}</span>}
        {base && base.toLowerCase() !== (d?.word || l.word).toLowerCase() && <span className="base">from “{base}”</span>}
      </div>
      {state === "loading" && <Loading label="Reading the sentence…" />}
      {err && <div className="err-text">{err}</div>}
      {d && state !== "loading" && (
        <>
          {d.meaning_in_context && <p className="meaning">{d.meaning_in_context}</p>}
          {d._raw && <p className="meaning">{d._raw}</p>}
          {d.general_meaning && (
            <p className="general">
              <b>Usually:</b> {d.general_meaning}
            </p>
          )}
          {d.note && <p className="note">{d.note}</p>}
        </>
      )}
      {dict && (
        <div className={"dict" + (d ? " secondary" : "")}>
          <div className="dict-label">Dictionary{d ? "" : " · works offline"}</div>
          <ol>
            {dict.senses.slice(0, allSenses ? undefined : d ? 2 : 3).map((s, i) => (
              <li key={i}>
                {(i === 0 || s.pos !== dict.senses[i - 1].pos) && <span className="dict-pos">{s.pos}</span>} {s.gloss}
                {s.example && <span className="dict-ex"> — “{s.example}”</span>}
                {s.synonyms.length > 0 && <span className="dict-syn"> Similar: {s.synonyms.join(", ")}</span>}
              </li>
            ))}
          </ol>
          {dict.senses.length > (d ? 2 : 3) && (
            <button className="link" onClick={() => setAllSenses((v) => !v)}>
              {allSenses ? "Fewer meanings" : `All ${dict.senses.length} meanings`}
            </button>
          )}
        </div>
      )}
      {dict === null && !d && state !== "loading" && <p className="muted small">Not in the offline dictionary.</p>}
      <blockquote className="ctx">{l.sentence}</blockquote>
      <div className="card-actions">
        {!d && state !== "checking" && (
          <button
            className={dict ? "" : "primary-action"}
            onClick={() => getMeaning(false)}
            disabled={state === "loading"}
            title="Ask the AI what the word means in this sentence"
          >
            ✦ {dict ? "Meaning here" : "Get meaning"}
          </button>
        )}
        {saved === null ? (
          <button onClick={() => saveWord()} disabled={saving} title="Add to your vocabulary notebook">
            ☆ Save word
          </button>
        ) : (
          <button className="saved-on" onClick={unsave} title="Remove from your vocabulary notebook">
            ★ Saved · remove
          </button>
        )}
        <button onClick={() => onExplain("simplify", l.sentence)}>Simplify sentence</button>
        <button onClick={() => onExplain("translate", l.sentence)}>Translate</button>
        {d && (
          <button className="ghost" onClick={() => getMeaning(true)} title="Ask the AI again">
            ↻
          </button>
        )}
      </div>
      {data && <ProviderTag provider={data.provider} cached={data.cached} />}
    </div>
  );
}

export function ExplainCard({ bookId, l }: { bookId: string; l: Extract<Lookup, { kind: "text" }> }) {
  const [settings, set] = useSettings();
  const [mode, setMode] = useState<Mode>(l.mode);
  const lang = mode === "translate" ? settings.translateTo : settings.lang;
  const [data, setData] = useState<{ text: string; provider: Provider; cached: boolean } | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setMode(l.mode);
  }, [l.mode, l.text]);

  useEffect(() => {
    let live = true;
    setData(null);
    setErr("");
    api
      .explain(bookId, mode, l.text, l.paragraph, lang, tick > 0)
      .then((r) => live && setData({ text: r.result, provider: r.provider, cached: r.cached }))
      .catch((e) => live && setErr(e.message));
    return () => {
      live = false;
    };
  }, [bookId, mode, l.text, l.paragraph, lang, tick]);

  return (
    <div className="card-explain">
      <div className="tabs">
        {(["simplify", "explain", "translate"] as Mode[]).map((m) => (
          <button key={m} className={m === mode ? "on" : ""} onClick={() => setMode(m)}>
            {m[0].toUpperCase() + m.slice(1)}
          </button>
        ))}
        <select
          value={lang}
          onChange={(e) => (mode === "translate" ? set({ translateTo: e.target.value }) : set({ lang: e.target.value }))}
          aria-label="Language"
        >
          {LANGUAGES.filter((x) => mode !== "translate" || x !== "English").map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </div>
      <blockquote className="ctx">{l.text.length > 320 ? l.text.slice(0, 320) + "…" : l.text}</blockquote>
      {!data && !err && <Loading label={mode === "translate" ? "Translating…" : "Thinking…"} />}
      {err && (
        <div className="err-text">
          {err}{" "}
          <button className="link" onClick={() => setTick((t) => t + 1)}>
            Try again
          </button>
        </div>
      )}
      {data && (
        <div className="answer" lang={lang === "English" ? "en" : undefined}>
          <Markdown text={data.text} />
        </div>
      )}
      {data && (
        <div className="card-actions">
          <button onClick={() => navigator.clipboard?.writeText(data.text)}>Copy</button>
          <button className="ghost" onClick={() => setTick((t) => t + 1)} title="Ask again">
            ↻
          </button>
        </div>
      )}
      {data && <ProviderTag provider={data.provider} cached={data.cached} />}
    </div>
  );
}

export const HL_COLORS: HlColor[] = ["yellow", "green", "blue", "pink"];

export function SelectionBar({
  anchor,
  words,
  onAction,
  onHighlight,
}: {
  anchor: Anchor;
  words: number;
  onAction: (a: Mode | "meaning") => void;
  onHighlight: (color: HlColor, note: boolean) => void;
}) {
  const narrow = isNarrow();
  const style = narrow
    ? undefined
    : {
        top: Math.max(64, anchor.top - 52),
        left: Math.max(8, Math.min((anchor.left + anchor.right) / 2 - 230, window.innerWidth - 470)),
      };
  return (
    <div className={"selbar" + (narrow ? " bottom" : "")} style={style} onPointerDown={(e) => e.preventDefault()}>
      <span className="hl-dots">
        {HL_COLORS.map((c) => (
          <button key={c} className={"dot hl-" + c} title={`Highlight ${c}`} onClick={() => onHighlight(c, false)} />
        ))}
      </span>
      <button onClick={() => onHighlight("yellow", true)}>Note</button>
      <span className="sep" />
      {words <= 4 && <button onClick={() => onAction("meaning")}>Meaning</button>}
      <button onClick={() => onAction("simplify")}>Simplify</button>
      <button onClick={() => onAction("explain")}>Explain</button>
      <button onClick={() => onAction("translate")}>Translate</button>
    </div>
  );
}

/** Card for an existing highlight: colour, note, look up the tapped word, delete. */
export function HighlightCard({
  hl,
  word,
  autoFocus,
  onChange,
  onDelete,
  onLookup,
}: {
  hl: Highlight;
  word?: string;
  autoFocus?: boolean;
  onChange: (p: { color?: HlColor; note?: string }) => void;
  onDelete: () => void;
  onLookup?: () => void;
}) {
  const [note, setNote] = useState(hl.note);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) area.current?.focus();
  }, [autoFocus]);
  return (
    <div className="hl-card">
      <blockquote className={"ctx hl-quote hl-" + hl.color}>{hl.text.length > 260 ? hl.text.slice(0, 260) + "…" : hl.text}</blockquote>
      <div className="hl-row">
        <span className="hl-dots">
          {HL_COLORS.map((c) => (
            <button
              key={c}
              className={"dot hl-" + c + (c === hl.color ? " on" : "")}
              title={c}
              onClick={() => onChange({ color: c })}
            />
          ))}
        </span>
        <span className="muted small">p. {hl.label}</span>
      </div>
      <textarea
        ref={area}
        className="hl-note"
        placeholder="Add a note…"
        value={note}
        rows={3}
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => note !== hl.note && onChange({ note })}
      />
      <div className="card-actions">
        {note !== hl.note && <button onClick={() => onChange({ note })}>Save note</button>}
        {hl.note && note === hl.note && (
          <button
            onClick={() => {
              setNote("");
              onChange({ note: "" });
            }}
          >
            Remove note
          </button>
        )}
        {word && onLookup && <button onClick={onLookup}>Meaning of “{word}”</button>}
        <button className="ghost danger" onClick={onDelete}>
          Delete highlight
        </button>
      </div>
    </div>
  );
}
