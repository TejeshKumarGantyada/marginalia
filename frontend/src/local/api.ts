/** The reader's API without a server: same functions and results as the Python backend, from browser storage. */
import {
  entityKey, type Block, type CrossLink, type Definition, type Grade, type Knowledge, type Links, type Passage, type Recap,
  type ServerApi, type Summary, type VocabWord,
} from "../api";
import { cached, complete, geminiKey, keepAnswer, model, parseJson, rateLimited, savedAnswer } from "./gemini";
import { askPrompt, definePrompt, explainPrompt, recapPrompt, summaryPrompt } from "./prompts";
import { mentions, search, searchable, type Searchable } from "./search";
import { collect } from "./study";
import {
  all, byBook, forgetImages, get, ofBook, patch, tx,
  type BookState, type HighlightRow, type LocalBlock, type StoredBook, type VocabRow,
} from "./store";
import { readZip } from "./zip";

/** Same format as the backend's timestamps: "2026-01-31 08:15:00", in UTC. */
const ts = (d = new Date()) => d.toISOString().slice(0, 19).replace("T", " ");
const onlyOnPc = async (): Promise<never> => {
  throw new Error("This is only available in Marginalia on the PC.");
};
const ok = { ok: true };

const MINOR = /^(cover|main title|title|half title|copyright|contents|table of contents|index|notes|notes and references|references|bibliography|acknowledg)/i;

async function stored(id: string): Promise<StoredBook> {
  const b = await get<StoredBook>("books", id);
  if (!b) throw new Error("This book isn't on this device. Add its file from the library page.");
  return b;
}
const blankState = (b: StoredBook): BookState => ({
  id: b.id, title: b.book.title, author: b.book.author, pos_chapter: 0, pos_seq: 0, pos_page: 1, pos_updated_at: null,
  finished: 0, read_marks: {}, opened_at: null,
});
const stateOf = async (b: StoredBook) => (await get<BookState>("state", b.id)) || blankState(b);
const labeller = (b?: StoredBook) => (page: number | null) => (page ? b?.book.page_labels[page - 1] || String(page) : "");

// ---------------------------------------------------------------- book text, kept in memory for the open book
let text: { id: string; version: number; blocks: LocalBlock[]; index?: Searchable } | null = null;
async function blocksOf(b: StoredBook, keep = true) {
  if (text?.id === b.id && text.version === b.version) return text;
  const chapters = await all<LocalBlock[]>("blocks", ofBook(b.id));
  const t = { id: b.id, version: b.version, blocks: chapters.flat() } as NonNullable<typeof text>;
  if (keep) text = t;
  return t;
}
async function indexOf(b: StoredBook, keep = true) {
  const t = await blocksOf(b, keep);
  return (t.index ??= searchable(t.blocks));
}

// ---------------------------------------------------------------- summaries and people: from the book file, else made here with AI

const AI = "gemini" as const;
/** An AI answer belongs to one version of the book's text. */
const madeKey = (what: string, b: StoredBook, ...rest: (string | number)[]) => [what, 1, b.id, b.hash || "", ...rest];
const chapterText = async (id: string, idx: number, upto = Infinity) =>
  ((await get<Block[]>("blocks", [id, idx])) || []).filter((x) => (x.kind === "p" || x.kind === "h") && x.seq <= upto).map((x) => x.text).join("\n\n");
async function summaryOf(b: StoredBook, idx: number) {
  const own = b.summaries[String(idx)];
  if (own) return own;
  const made = await savedAnswer<Summary>(madeKey("summary", b, idx));
  return made ? { summary: made, provider: AI } : null;
}
async function shortsOf(b: StoredBook): Promise<Record<string, string>> {
  const list = await Promise.all(b.chapters.map(async (c) => [String(c.idx), (await summaryOf(b, c.idx))?.summary.short || ""]));
  return Object.fromEntries(list.filter(([, s]) => s));
}
async function knowledgeOf(b: StoredBook): Promise<StoredBook["knowledge"]> {
  if (b.knowledge.data) return b.knowledge;
  const made = await savedAnswer<Knowledge["data"]>(madeKey("knowledge", b));
  return made ? { data: made, provider: AI } : b.knowledge;
}
const jobs = new Map<string, NonNullable<Knowledge["job"]>>();
const titleOf = async (id: string) => (await stateOf(await stored(id))).title;

// ---------------------------------------------------------------- adding books

type BookFile = Pick<StoredBook, "book" | "chapters" | "figures" | "summaries" | "knowledge"> & {
  format: string;
  version: number;
  hash?: string;
  blocks: LocalBlock[];
  progress?: Pick<BookState, "pos_chapter" | "pos_seq" | "pos_page" | "pos_updated_at" | "finished" | "read_marks">;
};

/** expected: the id a download should contain, so a mixed-up file can't replace another book. */
export async function addBook(file: Blob, expected?: string) {
  const zip = await readZip(file);
  const entry = zip.get("book.json");
  if (!entry) throw new Error("this isn't a Marginalia book file");
  const f = JSON.parse(new TextDecoder().decode(await entry.bytes())) as BookFile;
  if (f.format !== "marginalia-book" || !f.book?.id) throw new Error("this isn't a Marginalia book file");
  if (f.version > 1) throw new Error("this file was made by a newer Marginalia. Reload the site and try again");
  const id = f.book.id;
  if (expected && id !== expected) throw new Error("the file contains a different book. Upload your books again");
  const chapters = new Map<number, LocalBlock[]>(f.chapters.map((c) => [c.idx, []]));
  for (const b of f.blocks) chapters.get(b.chapter_idx)?.push(b);
  const images: [string, Blob][] = [];
  for (const [name, e] of zip) {
    const m = name.match(/^(cover|figures\/\d+|pages\/\d+)\.(jpg|png|webp)$/);
    if (m) images.push([m[1], new Blob([await e.bytes()], { type: m[2] === "jpg" ? "image/jpeg" : `image/${m[2]}` })]);
  }
  const row: StoredBook = {
    id, book: f.book, chapters: f.chapters, figures: f.figures, summaries: f.summaries, knowledge: f.knowledge,
    added_at: ts(), hash: f.hash, version: Date.now(),
  };
  // one transaction: a book is either completely there or not at all
  await tx(["books", "blocks", "images", "state"], "readwrite", async (s, w) => {
    s("blocks").delete(ofBook(id));
    s("images").delete(ofBook(id));
    s("books").put(row);
    for (const [idx, list] of chapters) s("blocks").put(list, [id, idx]);
    for (const [name, blob] of images) s("images").put(blob, [id, name]);
    const old = (await w(s("state").get(id))) as BookState | undefined;
    if (!old) s("state").put({ ...blankState(row), ...f.progress });
    else if (!old.renamed) s("state").put({ ...old, title: f.book.title, author: f.book.author });
  });
  forgetImages(id);
  if (text?.id === id) text = null;
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear books when space runs low
  return { id };
}

// ---------------------------------------------------------------- backup of what the reader made

type Backup = { format: "marginalia-backup"; version: 1; made_at: string; state: BookState[]; vocab: VocabRow[]; highlights: HighlightRow[] };

export async function makeBackup(): Promise<Blob> {
  const [state, vocab, highlights] = await Promise.all([
    all<BookState>("state"), all<VocabRow>("vocab"), all<HighlightRow>("highlights"),
  ]);
  const b: Backup = { format: "marginalia-backup", version: 1, made_at: ts(), state, vocab, highlights };
  return new Blob([JSON.stringify(b)], { type: "application/json" });
}

/** Merge a backup into this device: nothing here is deleted, and the newer reading position wins. */
export async function restoreBackup(file: File): Promise<string> {
  let b: Backup;
  try {
    b = JSON.parse(await file.text());
  } catch {
    throw new Error("this isn't a Marginalia backup file");
  }
  if (b?.format !== "marginalia-backup" || !Array.isArray(b.state) || !Array.isArray(b.vocab) || !Array.isArray(b.highlights))
    throw new Error("this isn't a Marginalia backup file");
  let words = 0;
  let marks = 0;
  await tx(["state", "vocab", "highlights"], "readwrite", async (s, w) => {
    const states = new Map(((await w(s("state").getAll())) as BookState[]).map((x) => [x.id, x]));
    for (const x of b.state) {
      const mine = states.get(x.id);
      if (!mine || (x.pos_updated_at || "") > (mine.pos_updated_at || "")) s("state").put({ ...mine, ...x });
    }
    const wkey = (x: VocabRow) => `${x.book_id}\n${x.word_key}`;
    const have = new Map(((await w(s("vocab").getAll())) as VocabRow[]).map((x) => [wkey(x), x]));
    for (const { id: _, ...x } of b.vocab) {
      const mine = have.get(wkey(x as VocabRow));
      if (!mine) s("vocab").add(x), words++;
      else if (x.reps > mine.reps) s("vocab").put({ ...x, id: mine.id });
    }
    const hkey = (x: HighlightRow) => `${x.book_id}\n${x.seq}\n${x.start}\n${x.end}`;
    const hl = new Map(((await w(s("highlights").getAll())) as HighlightRow[]).map((x) => [hkey(x), x]));
    for (const { id: _, ...x } of b.highlights) {
      const mine = hl.get(hkey(x as HighlightRow));
      if (!mine) s("highlights").add(x), marks++;
      else if (x.note && !mine.note) s("highlights").put({ ...mine, note: x.note });
    }
  });
  return `Backup added: ${marks} new highlight${marks === 1 ? "" : "s"}, ${words} new word${words === 1 ? "" : "s"}, and your reading positions.`;
}

/** Highlights, notes and words of one book as Markdown (same layout as the PC version). */
export async function notesFile(id: string): Promise<{ name: string; blob: Blob }> {
  const b = await stored(id);
  const st = await stateOf(b);
  const label = labeller(b);
  const hls = (await byBook<HighlightRow>("highlights", id)).sort((x, y) => x.seq - y.seq || x.start - y.start);
  const vocab = (await byBook<VocabRow>("vocab", id)).sort((x, y) => x.word_key.localeCompare(y.word_key));
  const day = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
  const out = [`# ${st.title}`, st.author ? `*${st.author}*` : "", "", `Highlights and notes exported from Marginalia on ${day}.`, ""];
  let last = -1;
  for (const h of hls) {
    if (h.chapter_idx !== last) {
      last = h.chapter_idx;
      out.push("", `## ${b.chapters.find((c) => c.idx === last)?.title || "Chapter"}`, "");
    }
    out.push(`> ${h.text.trim()}`, `> — p. ${label(h.page || 1)}`);
    if (h.note) out.push("", `**Note:** ${h.note}`);
    out.push("");
  }
  if (vocab.length) out.push("", "## Vocabulary", "", ...vocab.map((v) => `- **${v.word}** — ${v.meaning}`));
  return {
    name: (st.title.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "notes") + "-notes.md",
    blob: new Blob([out.join("\n").trim() + "\n"], { type: "text/markdown" }),
  };
}

export function saveFile(name: string, blob: Blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

// ---------------------------------------------------------------- vocabulary reviews (simplified SM-2, as in study.py)

const GRADES: Grade[] = ["again", "hard", "good", "easy"];
function schedule(c: VocabRow, g: Grade) {
  const { interval_days: i, ease: e, reps: r, lapses: l } = c;
  if (g === "again") return { interval_days: 10 / 1440, ease: Math.max(1.3, e - 0.2), reps: 0, lapses: l + 1 };
  if (g === "hard") return { interval_days: Math.max(1, r ? i * 1.2 : 1), ease: Math.max(1.3, e - 0.15), reps: r + 1, lapses: l };
  if (g === "good") return { interval_days: r === 0 ? 1 : r === 1 ? 3 : i * e, ease: e, reps: r + 1, lapses: l };
  return { interval_days: r === 0 ? 4 : i * e * 1.3, ease: e + 0.15, reps: r + 1, lapses: l };
}
const describe = (d: number) =>
  d < 1 / 24 ? `${Math.round(d * 1440)} min` : d < 1 ? `${Math.round(d * 24)} h` : d < 30 ? `${Math.round(d)} d` : `${Math.round(d / 30)} mo`;
const wordKey = (w: string) => w.trim().toLowerCase().replace(/\s+/g, " ");

async function asWords(rows: VocabRow[]): Promise<VocabWord[]> {
  const books = new Map((await all<StoredBook>("books")).map((b) => [b.id, b]));
  const states = new Map((await all<BookState>("state")).map((s) => [s.id, s]));
  return rows.map((r) => ({
    ...r,
    book_title: states.get(r.book_id)?.title || books.get(r.book_id)?.book.title || "",
    label: labeller(books.get(r.book_id))(r.page),
  }));
}

let linksMemo: { key: string; links: Links } | null = null;

export const localApi: ServerApi = {
  // ------------------------------------------------------------ library
  books: async () => {
    const states = new Map((await all<BookState>("state")).map((s) => [s.id, s]));
    return (await all<StoredBook>("books"))
      .map((b) => ({ b, st: states.get(b.id) || blankState(b) }))
      .sort((x, y) => (y.st.opened_at || y.b.added_at).localeCompare(x.st.opened_at || x.b.added_at))
      .map(({ b, st }) => ({
        ...b.book, title: st.title, author: st.author, status: "ready" as const, progress: 1, message: "", ocr_pages: 0,
        pos_chapter: st.pos_chapter, pos_seq: st.pos_seq, pos_page: st.pos_page, finished: st.finished,
        chapter_count: b.chapters.length, cover_version: b.version, hash: b.hash,
      }));
  },
  book: async (id) => {
    const b = await stored(id);
    const st = await stateOf(b);
    await tx(["state"], "readwrite", (s) => void s("state").put({ ...st, opened_at: ts() }));
    return {
      ...b.book, title: st.title, author: st.author, status: "ready", progress: 1, message: "", ocr_pages: 0,
      pos_chapter: st.pos_chapter, pos_seq: st.pos_seq, pos_page: st.pos_page, pos_updated_at: st.pos_updated_at,
      finished: st.finished, read_marks: st.read_marks, cover_version: b.version, chapters: b.chapters,
      figure_count: b.figures.length, enriched: Object.keys(b.summaries).length > 0,
      has_pages: false, // the original page scans stay on the PC
    };
  },
  upload: (file) => addBook(file),
  /** Removes the book's text and pictures; highlights, words and position stay for when it is added again. */
  remove: async (id) => {
    await tx(["books", "blocks", "images"], "readwrite", (s) => {
      s("books").delete(id);
      s("blocks").delete(ofBook(id));
      s("images").delete(ofBook(id));
    });
    forgetImages(id);
    if (text?.id === id) text = null;
    return ok;
  },
  rename: async (id, title, author) => {
    const b = await stored(id);
    const st = await stateOf(b);
    await tx(["state"], "readwrite", (s) =>
      void s("state").put({ ...st, title: title.trim() || st.title, author: author.trim(), renamed: true }));
    return ok;
  },
  reprocess: onlyOnPc,
  identify: onlyOnPc,
  usePageCover: onlyOnPc,

  // ------------------------------------------------------------ reading
  chapter: async (id, idx) => {
    const b = await stored(id);
    const chapter = b.chapters.find((c) => c.idx === idx);
    if (!chapter) throw new Error("Chapter not found");
    return { chapter, blocks: (await get<Block[]>("blocks", [id, idx])) || [] };
  },
  locate: async (id, page) => {
    const { blocks } = await blocksOf(await stored(id));
    const x = blocks.find((b) => b.page >= page) || blocks[blocks.length - 1];
    if (!x) throw new Error("Page not found");
    return { chapter: x.chapter_idx, seq: x.seq, page: x.page };
  },
  savePosition: async (id, chapter, seq, page) => {
    await patch<BookState>("state", id, (s) => {
      Object.assign(s, { pos_chapter: chapter, pos_seq: seq, pos_page: page, pos_updated_at: ts() });
    });
    return ok;
  },
  figures: async (id) => (await stored(id)).figures,
  markChapter: async (id, idx, read) => {
    await patch<BookState>("state", id, (s) => {
      s.read_marks = { ...s.read_marks, [String(idx)]: read };
      if (!read) s.finished = 0;
    });
    return ok;
  },
  markBook: async (id, read) => {
    const n = (await stored(id)).chapters;
    await patch<BookState>("state", id, (s) => {
      s.read_marks = read ? Object.fromEntries(n.map((c) => [String(c.idx), true])) : {};
      s.finished = read ? 1 : 0;
      if (!read) Object.assign(s, { pos_chapter: 0, pos_seq: 0, pos_page: 1, pos_updated_at: null });
    });
    return ok;
  },
  overview: async (id) =>
    shortsOf(await stored(id)),
  summary: async (id, idx) => (await summaryOf(await stored(id), idx)) || { summary: null, provider: null },
  makeSummary: async (id, idx) => {
    const b = await stored(id);
    const text = await chapterText(id, idx);
    if (text.split(/\s+/).length < 40) throw new Error("This chapter is too short to summarise");
    const chapter = b.chapters.find((c) => c.idx === idx)?.title || "";
    const summary = parseJson<Summary>(await complete(summaryPrompt(await titleOf(id), chapter, text), { json: true, seconds: 90 }));
    await keepAnswer(madeKey("summary", b, idx), summary);
    return { summary, provider: AI };
  },

  // ------------------------------------------------------------ search, recap, people…
  search: async (id, q, upto) => {
    const b = await stored(id);
    return search(await indexOf(b), q, labeller(b), 40, upto);
  },
  mentions: async (id, name, upto) => {
    const b = await stored(id);
    return mentions(await indexOf(b), name, labeller(b), upto);
  },
  searchLibrary: async (q) => {
    const out: { book_id: string; title: string; hits: Passage[] }[] = [];
    for (const { id, title } of await localApi.books()) {
      const b = await stored(id);
      const hits = search(await indexOf(b, false), q, labeller(b), 8); // not kept: a whole library is too much memory
      if (hits.length) out.push({ book_id: id, title, hits });
    }
    return out.sort((a, b) => b.hits.length - a.hits.length);
  },
  ask: async (id, question, upto, refresh = false) => {
    const b = await stored(id);
    const index = await indexOf(b);
    const texts = new Map(index.blocks.map((x) => [x.seq, x.text]));
    const passages = search(index, question, labeller(b), 14, upto).map((p, i) => ({
      ...p, id: i + 1, chapter_title: b.chapters.find((c) => c.idx === p.chapter)?.title || "",
    }));
    const { result: answer, cached: had } = await cached(madeKey("ask", b, question.trim().toLowerCase(), upto ?? "all"), refresh, async () =>
      (
        await complete(
          askPrompt(
            await titleOf(id),
            question,
            passages.map((p) => ({ label: p.label, chapter: p.chapter_title, text: texts.get(p.seq) || "" })),
            upto !== undefined,
          ),
          { seconds: 40 },
        )
      ).trim(),
    );
    const used = new Set([...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
    return { answer, provider: AI, cached: had, passages: passages.map((p) => ({ ...p, cited: used.has(p.id) })) };
  },
  recap: async (id): Promise<Recap> => {
    const b = await stored(id);
    const st = await stateOf(b);
    const shorts = await shortsOf(b);
    const short = (idx: number) => shorts[String(idx)] || "";
    const cur = b.chapters.find((c) => c.idx === st.pos_chapter);
    const read = (await blocksOf(b)).blocks.filter((x) => x.kind === "p" && x.seq <= st.pos_seq);
    return {
      last_read_at: st.pos_updated_at,
      chapter: cur ? { idx: cur.idx, title: cur.title, short: short(cur.idx) } : null,
      started: st.pos_seq > (cur?.start_seq || 0) + 1,
      page_label: labeller(b)(st.pos_page || 1),
      previous: b.chapters
        .filter((c) => c.idx < st.pos_chapter && !MINOR.test(c.title))
        .slice(-3)
        .map((c) => ({ idx: c.idx, title: c.title, short: short(c.idx) })),
      last_paragraphs: read.slice(-2).map((x) => x.text),
    };
  },
  aiRecap: async (id) => {
    const b = await stored(id);
    const st = await stateOf(b);
    const { result } = await cached(madeKey("recap", b, st.pos_seq), false, async () => {
      const shorts = await shortsOf(b);
      const before = b.chapters.filter((c) => c.idx < st.pos_chapter && shorts[c.idx]).map((c) => `- ${shorts[c.idx]}`).join("\n").slice(-4000);
      const chapter = b.chapters.find((c) => c.idx === st.pos_chapter)?.title || "";
      return (await complete(recapPrompt(st.title, before, chapter, await chapterText(id, st.pos_chapter, st.pos_seq)), { seconds: 40 })).trim();
    });
    return { recap: result, provider: AI };
  },
  knowledge: async (id) => ({ ...(await knowledgeOf(await stored(id))), job: jobs.get(id) || null }),
  buildKnowledge: async (id) => {
    const running = jobs.get(id);
    if (running && !running.error) return { started: false };
    const b = await stored(id);
    const title = await titleOf(id);
    const chapters = await Promise.all(
      b.chapters.filter((c) => !MINOR.test(c.title)).map(async (chapter) => ({ chapter, text: await chapterText(id, chapter.idx) })),
    );
    const job = { done: 0, total: chapters.length, error: "" };
    jobs.set(id, job);
    (async () => {
      const index = await indexOf(b);
      const label = labeller(b);
      const data = await collect(
        { id, hash: b.hash || "", title },
        chapters,
        {
          mentions: (name) => mentions(index, name, label),
          inChapter: (q, idx) => search(searchable(index.blocks.filter((x) => x.chapter_idx === idx)), q, label, 1)[0],
        },
        (done) => (job.done = done),
      );
      await keepAnswer(madeKey("knowledge", b), data);
      linksMemo = null;
      jobs.delete(id);
    })().catch((e) => (job.error = (e as Error).message));
    return { started: true };
  },
  links: async () => {
    const books = await all<StoredBook>("books");
    const key = books.map((b) => `${b.id}:${b.version}`).join();
    if (linksMemo?.key === key) return linksMemo.links;
    const states = new Map((await all<BookState>("state")).map((s) => [s.id, s]));
    const links: Links = { people: {}, glossary: {}, places: {} };
    for (const b of books) {
      const d = (await knowledgeOf(b)).data;
      const add = (kind: keyof Links, name: string, x: { seq?: number; label?: string }, chapter: number) => {
        const k = entityKey(name);
        const list: CrossLink[] = (k && (links[kind][k] ??= [])) || [];
        if (!list.some((l) => l.book_id === b.id))
          list.push({ book_id: b.id, title: states.get(b.id)?.title || b.book.title, seq: x.seq, label: x.label || "", chapter });
      };
      const chapterAt = (seq: number | undefined, other: number) =>
        (seq !== undefined && b.chapters.find((c) => seq >= c.start_seq && seq <= c.end_seq)?.idx) || other;
      for (const p of d?.people || []) add("people", p.name, p, p.seq_chapter ?? chapterAt(p.seq, p.chapters?.[0] || 0));
      for (const t of d?.glossary || []) add("glossary", t.term, t, t.seq_chapter ?? chapterAt(t.seq, t.chapter));
      for (const p of d?.places || []) add("places", p.name, p, p.seq_chapter ?? chapterAt(p.seq, p.chapters?.[0] || 0));
    }
    for (const kind of ["people", "glossary", "places"] as const)
      links[kind] = Object.fromEntries(Object.entries(links[kind]).filter(([, l]) => l.length > 1));
    linksMemo = { key, links };
    return links;
  },

  // ------------------------------------------------------------ vocabulary
  saveWord: async (v) => {
    const key = wordKey(v.word);
    return tx(["vocab"], "readwrite", async (s, w) => {
      const rows = (await w(s("vocab").index("book").getAll(v.book_id))) as VocabRow[];
      const old = rows.find((r) => r.word_key === key);
      if (old) {
        for (const f of ["meaning", "general", "note", "base_form"] as const) old[f] = v[f] || old[f];
        s("vocab").put(old);
        return { id: old.id, new: false };
      }
      const now = ts();
      const row: Omit<VocabRow, "id"> = {
        book_id: v.book_id, word: v.word.trim(), word_key: key, base_form: v.base_form || "",
        part_of_speech: v.part_of_speech || "", meaning: v.meaning || "", general: v.general || "", note: v.note || "",
        sentence: v.sentence || "", chapter_idx: v.chapter ?? null, seq: v.seq ?? null, page: v.page ?? null,
        created_at: now, due_at: now, interval_days: 0, ease: 2.5, reps: 0, lapses: 0,
      };
      return { id: (await w(s("vocab").add(row))) as number, new: true };
    });
  },
  vocab: async (bookId) => {
    const rows = await all<VocabRow>("vocab");
    const now = ts();
    const words = rows
      .filter((r) => !bookId || r.book_id === bookId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
    return { words: await asWords(words), due: rows.filter((r) => r.due_at <= now).length };
  },
  dueWords: async () => {
    const now = ts();
    const rows = (await all<VocabRow>("vocab")).filter((r) => r.due_at <= now).sort((a, b) => a.due_at.localeCompare(b.due_at)).slice(0, 30);
    return (await asWords(rows)).map((x, i) => ({
      ...x,
      preview: Object.fromEntries(GRADES.map((g) => [g, describe(schedule(rows[i], g).interval_days)])) as Record<Grade, string>,
    }));
  },
  review: async (id, grade) => {
    let days = 0;
    const found = await patch<VocabRow>("vocab", id, (r) => {
      Object.assign(r, schedule(r, grade));
      days = r.interval_days;
      r.due_at = ts(new Date(Date.now() + days * 86_400_000));
    });
    if (!found) throw new Error("This word was deleted");
    return { in: describe(days) };
  },
  checkWord: async (bookId, word) => ({
    id: (await byBook<VocabRow>("vocab", bookId)).find((r) => r.word_key === wordKey(word))?.id ?? null,
  }),
  deleteWord: async (id) => {
    await tx(["vocab"], "readwrite", (s) => void s("vocab").delete(id));
    return ok;
  },
  deleteAllWords: async (bookId) => {
    const ids = bookId ? (await byBook<VocabRow>("vocab", bookId)).map((r) => r.id) : null;
    await tx(["vocab"], "readwrite", (s) => {
      if (ids) for (const id of ids) s("vocab").delete(id);
      else s("vocab").clear();
    });
    return ok;
  },

  // ------------------------------------------------------------ highlights
  highlights: async (id) => {
    const label = labeller(await stored(id));
    return (await byBook<HighlightRow>("highlights", id))
      .sort((a, b) => a.seq - b.seq || a.start - b.start)
      .map((h) => ({ ...h, label: label(h.page || 1) }));
  },
  addHighlight: async (id, h) => {
    const blk = (await blocksOf(await stored(id))).blocks.find((b) => b.seq === h.seq);
    if (!blk) throw new Error("Passage not found");
    const start = Math.max(0, h.start);
    const end = Math.min(blk.text.length, h.end);
    if (end <= start) throw new Error("Empty highlight");
    const row: Omit<HighlightRow, "id"> = {
      book_id: id, seq: h.seq, start, end, text: blk.text.slice(start, end), color: h.color, note: h.note || "",
      chapter_idx: blk.chapter_idx, page: blk.page, created_at: ts(),
    };
    return { id: await tx(["highlights"], "readwrite", (s, w) => w(s("highlights").add(row)) as Promise<number>) };
  },
  editHighlight: async (hid, p) => {
    await patch<HighlightRow>("highlights", hid, (h) => {
      if (p.color) h.color = p.color;
      if (p.note !== undefined) h.note = p.note.trim();
    });
    return ok;
  },
  deleteHighlight: async (hid) => {
    await tx(["highlights"], "readwrite", (s) => void s("highlights").delete(hid));
    return ok;
  },

  // ------------------------------------------------------------ AI, with the reader's own Gemini key
  define: async (id, word, sentence, paragraph, refresh = false, cacheOnly = false) => {
    const key = ["define", 1, word.toLowerCase().trim(), sentence.trim()];
    if (cacheOnly) {
      const old = await savedAnswer<Definition>(key);
      return old ? { result: old, provider: AI, cached: true } : { result: null, provider: null, cached: false };
    }
    const r = await cached(key, refresh, async () =>
      parseJson<Definition>(
        await complete(definePrompt(await titleOf(id), word.slice(0, 80), sentence.slice(0, 1200), paragraph.slice(0, 6000)), { json: true }),
      ),
    );
    return { ...r, provider: AI };
  },
  explain: async (id, mode, selected, paragraph, lang, refresh = false) => {
    const t = selected.slice(0, 6000);
    const r = await cached(["explain", 1, mode, lang, t.trim()], refresh, async () =>
      (await complete(explainPrompt(mode, await titleOf(id), t, paragraph.slice(0, 6000), lang), { seconds: 30 })).trim(),
    );
    return { ...r, provider: AI };
  },
  status: async () => ({ gemini: { configured: !!geminiKey(), model, rate_limited: rateLimited() }, ollama: { ok: false, model: "" } }),
};
