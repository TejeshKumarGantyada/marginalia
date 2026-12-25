import { useEffect, useState } from "react";
import { api, type Grade, type VocabWord } from "./api";

/** Vocabulary notebook: every looked-up word, reviewed as flashcards with spaced repetition. */
export default function Vocab() {
  const [tab, setTab] = useState<"review" | "all">("review");
  const [words, setWords] = useState<VocabWord[] | null>(null);
  const [due, setDue] = useState<VocabWord[] | null>(null);
  const [dueCount, setDueCount] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [done, setDone] = useState(0);
  const [q, setQ] = useState("");
  const [book, setBook] = useState("");

  const load = () => {
    api.vocab().then((r) => {
      setWords(r.words);
      setDueCount(r.due);
    });
    api.dueWords().then(setDue);
  };
  useEffect(() => {
    document.title = "Vocabulary · Marginalia";
    load();
  }, []);

  const card = due?.[0];
  const [fetching, setFetching] = useState(false);

  const deleteCard = async () => {
    if (!card || !confirm(`Delete “${card.word}” from your vocabulary?`)) return;
    await api.deleteWord(card.id).catch(() => {});
    setFlipped(false);
    setDue((d) => (d || []).filter((w) => w.id !== card.id));
    setDueCount((c) => Math.max(0, c - 1));
    setWords((ws) => (ws || []).filter((w) => w.id !== card.id));
  };

  const fetchMeaning = async (w: VocabWord) => {
    setFetching(true);
    try {
      const r = await api.define(w.book_id, w.word, w.sentence, w.sentence);
      const d = r.result!;
      await api.saveWord({
        book_id: w.book_id,
        word: w.word,
        base_form: d.base_form || "",
        part_of_speech: d.part_of_speech || "",
        meaning: d.meaning_in_context || d._raw || "",
        general: d.general_meaning || "",
        note: d.note || "",
      });
      const upd = { ...w, meaning: d.meaning_in_context || d._raw || "", general: d.general_meaning || "", note: d.note || "" };
      setDue((ds) => (ds || []).map((x) => (x.id === w.id ? upd : x)));
      setWords((ws) => (ws || []).map((x) => (x.id === w.id ? upd : x)));
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setFetching(false);
    }
  };
  const grade = async (g: Grade) => {
    if (!card) return;
    await api.review(card.id, g);
    setFlipped(false);
    setDone((d) => d + 1);
    setDue((d) => {
      const rest = (d || []).slice(1);
      return g === "again" ? [...rest, card] : rest; // "again" comes back in this session
    });
    if (g !== "again") setDueCount((c) => Math.max(0, c - 1));
  };

  useEffect(() => {
    if (tab !== "review" || !card) return;
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input")) return;
      if (e.key === " ") {
        e.preventDefault();
        setFlipped((f) => !f);
      } else if (flipped && ["1", "2", "3", "4"].includes(e.key)) grade((["again", "hard", "good", "easy"] as Grade[])[+e.key - 1]);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  });

  const books = [...new Map((words || []).map((w) => [w.book_id, w.book_title])).entries()];
  const shown = (words || []).filter(
    (w) =>
      (!book || w.book_id === book) &&
      (!q || (w.word + " " + w.meaning + " " + w.sentence).toLowerCase().includes(q.toLowerCase())),
  );

  const blank = (sentence: string, word: string) => {
    const i = sentence.toLowerCase().indexOf(word.toLowerCase());
    if (i < 0) return sentence;
    return (
      <>
        {sentence.slice(0, i)}
        <b className="blank">{flipped ? sentence.slice(i, i + word.length) : "_____"}</b>
        {sentence.slice(i + word.length)}
      </>
    );
  };

  return (
    <div className="library vocab-page">
      <header className="lib-header">
        <div className="brand">
          <a className="icon-btn" href="#/" aria-label="Library">
            ‹
          </a>
          <h1>Vocabulary</h1>
        </div>
        <div className="seg">
          <button className={tab === "review" ? "on" : ""} onClick={() => setTab("review")}>
            Review{dueCount ? ` · ${dueCount}` : ""}
          </button>
          <button className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>
            All words{words ? ` · ${words.length}` : ""}
          </button>
        </div>
      </header>

      {tab === "review" &&
        (!due ? (
          <p className="muted">Loading…</p>
        ) : !card ? (
          <div className="empty">
            <div className="empty-art">✓</div>
            <h2>{done ? `All done — ${done} reviewed` : "Nothing to review right now"}</h2>
            <p>
              Words you look up while reading are saved here automatically. They come back for review just before you'd
              forget them.
            </p>
          </div>
        ) : (
          <div className="flash-wrap">
            <div className="flash-count">
              {due.length} left{done ? ` · ${done} done` : ""}
            </div>
            <div key={card.id} className={"flashcard" + (flipped ? " flipped" : "")} onClick={() => !flipped && setFlipped(true)}>
              <div className="fc-word">{card.word}</div>
              {card.part_of_speech && <div className="fc-pos">{card.part_of_speech}</div>}
              {card.sentence && <p className="fc-sentence">“{blank(card.sentence, card.word)}”</p>}
              {!flipped ? (
                <p className="muted small fc-hint">Think of the meaning, then tap (or press Space) to check</p>
              ) : (
                <div className="fc-back">
                  {card.meaning ? (
                    <p className="fc-meaning">{card.meaning}</p>
                  ) : (
                    <button className="btn" disabled={fetching} onClick={() => fetchMeaning(card)}>
                      {fetching ? "Getting meaning…" : "✦ Get meaning"}
                    </button>
                  )}
                  {card.general && (
                    <p className="small">
                      <b>Usually:</b> {card.general}
                    </p>
                  )}
                  {card.note && <p className="note">{card.note}</p>}
                  <a className="small" href={`#/book/${card.book_id}/at/${card.chapter_idx ?? 0}/${card.seq ?? 0}`}>
                    {card.book_title} ›
                  </a>
                </div>
              )}
            </div>
            <button className="link small danger fc-delete" onClick={deleteCard}>
              Delete this word
            </button>
            {flipped && (
              <div className="grades">
                {(["again", "hard", "good", "easy"] as Grade[]).map((g, i) => (
                  <button key={g} className={"grade " + g} onClick={() => grade(g)}>
                    <b>{g[0].toUpperCase() + g.slice(1)}</b>
                    <small>
                      {card.preview?.[g]} · {i + 1}
                    </small>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}

      {tab === "all" && (
        <>
          <div className="vocab-filters">
            <input className="filter" placeholder="Search your words…" value={q} onChange={(e) => setQ(e.target.value)} />
            {books.length > 1 && (
              <select value={book} onChange={(e) => setBook(e.target.value)}>
                <option value="">All books</option>
                {books.map(([id, t]) => (
                  <option key={id} value={id}>
                    {t}
                  </option>
                ))}
              </select>
            )}
          </div>
          {words && !words.length && (
            <p className="muted">No words yet. While reading, tap a word and press “☆ Save word”.</p>
          )}
          {!!shown.length && (
            <div className="vocab-bulk">
              <span className="muted small">{shown.length} words</span>
              <button
                className="link small danger"
                onClick={async () => {
                  const scope = book ? `all ${shown.length} words from this book` : `all ${words!.length} words`;
                  if (!confirm(`Delete ${scope}? This cannot be undone.`)) return;
                  await api.deleteAllWords(book || undefined).catch(() => {});
                  load();
                }}
              >
                Delete all
              </button>
            </div>
          )}
          <ul className="word-list">
            {shown.map((w) => (
              <li key={w.id}>
                <div className="wl-head">
                  <b>{w.word}</b>
                  {w.part_of_speech && <em>{w.part_of_speech}</em>}
                  <span className="wl-stage">{w.reps === 0 ? "new" : `next in ${Math.max(1, Math.round(w.interval_days))} d`}</span>
                </div>
                <p>{w.meaning}</p>
                {w.sentence && <p className="wl-sentence">“{w.sentence}”</p>}
                <div className="wl-foot">
                  <a href={`#/book/${w.book_id}/at/${w.chapter_idx ?? 0}/${w.seq ?? 0}`}>
                    {w.book_title}
                    {w.label ? `, p. ${w.label}` : ""}
                  </a>
                  <span className="wl-tools">
                    {!w.meaning && (
                      <button className="link small" disabled={fetching} onClick={() => fetchMeaning(w)}>
                        ✦ Get meaning
                      </button>
                    )}
                    <button
                      className="link small danger"
                      onClick={() => {
                        if (confirm(`Delete “${w.word}” from your vocabulary?`)) api.deleteWord(w.id).then(load);
                      }}
                    >
                      🗑 Delete
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
