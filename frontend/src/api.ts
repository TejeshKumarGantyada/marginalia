import { localApi } from "./local/api";
import { LOCAL } from "./mode";

export type Book = {
  id: string;
  title: string;
  author: string;
  page_count: number;
  status: "queued" | "processing" | "ready" | "error";
  progress: number;
  message: string;
  ocr_pages: number;
  pos_chapter: number;
  pos_seq: number;
  pos_page: number;
  chapter_count?: number;
  cover_version?: number;
  cover_source?: string | null;
  finished?: number;
  format?: "pdf" | "epub";
  hash?: string; // which version of its book file this is (server-less site only)
};

export type Chapter = {
  idx: number;
  title: string;
  start_seq: number;
  end_seq: number;
  start_page: number;
  end_page: number;
  words: number;
};

export type BookDetail = Book & {
  chapters: Chapter[];
  figure_count: number;
  enriched: boolean;
  page_labels: string[];
  pos_updated_at: string | null;
  read_marks: Record<string, boolean>;
  has_pages?: boolean;
};

/** A chapter counts as read if you marked it so, otherwise if your position is past it. */
export const chapterRead = (book: BookDetail, idx: number, current: number) =>
  book.read_marks?.[String(idx)] ?? idx < current;

/** Printed page number for a PDF page ("12", "xvi"), falling back to the PDF page number. */
export const pageLabel = (book: { page_labels?: string[] }, page: number) =>
  book.page_labels?.[page - 1] || `${page}`;

/** Last printed (arabic) page number, for "p. 10 of 135". */
export const printedTotal = (book: { page_labels?: string[]; page_count: number }) => {
  const nums = (book.page_labels || []).filter((l) => /^\d+$/.test(l)).map(Number);
  return nums.length ? Math.max(...nums) : book.page_count;
};

export type Block = {
  seq: number;
  page: number;
  kind: "p" | "h" | "fig" | "page";
  level: number;
  text: string;
  figure_id: number | null;
  width: number | null;
  height: number | null;
};

export type Figure = {
  id: number;
  page: number;
  seq: number;
  chapter_idx: number;
  caption: string;
  width: number;
  height: number;
};

export type Definition = {
  word?: string;
  base_form?: string;
  part_of_speech?: string;
  kind?: string;
  meaning_in_context?: string;
  general_meaning?: string;
  note?: string;
  _raw?: string;
};

export type Summary = {
  short?: string;
  key_points?: string[];
  detailed?: string;
  people?: string[];
  terms?: string[];
  _raw?: string;
};

export type Provider = "gemini" | "ollama" | "claude" | null;

export type Passage = {
  seq: number;
  page: number;
  chapter: number;
  label: string;
  snippet: string;
  id?: number;
  chapter_title?: string;
  cited?: boolean;
};
type Located = { seq?: number; page?: number; label?: string; mention_count?: number; seq_chapter?: number };
export type Person = Located & { name: string; description: string; chapters: number[] };
export type TimelineEvent = Located & {
  date: string;
  year: number;
  event: string;
  chapter: number;
  note?: string;
};
export type Term = Located & { term: string; definition: string; chapter: number };
export type Knowledge = {
  data: { people: Person[]; timeline: TimelineEvent[]; glossary: Term[]; places?: Place[] } | null;
  provider: Provider;
  job: { done: number; total: number; error: string } | null;
};
export type Place = Located & { name: string; description: string; lat: number; lon: number; chapters: number[] };
export type VocabWord = {
  id: number;
  book_id: string;
  book_title: string;
  word: string;
  base_form: string;
  part_of_speech: string;
  meaning: string;
  general: string;
  note: string;
  sentence: string;
  chapter_idx: number | null;
  seq: number | null;
  page: number | null;
  label?: string;
  due_at: string;
  reps: number;
  interval_days: number;
  preview?: Record<Grade, string>;
};
export type Grade = "again" | "hard" | "good" | "easy";
export type Highlight = {
  id: number;
  seq: number;
  start: number;
  end: number;
  text: string;
  color: HlColor;
  note: string;
  chapter_idx: number;
  page: number;
  label: string;
};
export type HlColor = "yellow" | "green" | "blue" | "pink";
export type CrossLink = { book_id: string; title: string; seq?: number; label?: string; chapter: number };
export type Links = Record<"people" | "glossary" | "places", Record<string, CrossLink[]>>;
/** Same normalisation as the server, to match names across books. */
export const entityKey = (name: string) =>
  name
    .toLowerCase()
    .trim()
    .replace(/^(st|dr|sir|swami|guru|chhatrapati|mr|mrs|ms)\.?\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export type AskResult ={ answer: string; provider: Provider; cached: boolean; passages: Passage[] };
export type Recap = {
  last_read_at: string | null;
  chapter: { idx: number; title: string; short: string } | null;
  started: boolean;
  page_label: string;
  previous: { idx: number; title: string; short: string }[];
  last_paragraphs: string[];
};
export type AIResult<T> = { result: T; provider: Provider; cached: boolean };

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (r.status === 401) {
    // server copy with a password (DEPLOY.md): the login cookie is missing or the password changed
    window.location.assign("/login?next=" + encodeURIComponent(location.pathname + location.hash));
  }
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      const j = await r.json();
      if (j.detail) msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return r.json();
}

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const serverApi = {
  books: () => req<Book[]>("/api/books"),
  book: (id: string) => req<BookDetail>(`/api/books/${id}`),
  upload: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return req<{ id: string }>("/api/books", { method: "POST", body: fd });
  },
  remove: (id: string) => req(`/api/books/${id}`, { method: "DELETE" }),
  rename: (id: string, title: string, author: string) => req(`/api/books/${id}`, json({ title, author }, "PATCH")),
  reprocess: (id: string) => req(`/api/books/${id}/reprocess`, { method: "POST" }),
  chapter: (id: string, idx: number) => req<{ chapter: Chapter; blocks: Block[] }>(`/api/books/${id}/chapters/${idx}`),
  locate: (id: string, page: number) =>
    req<{ chapter: number; seq: number; page: number }>(`/api/books/${id}/locate?page=${page}`),
  savePosition: (id: string, chapter: number, seq: number, page: number) =>
    req(`/api/books/${id}/position`, json({ chapter, seq, page }, "PUT")),
  figures: (id: string) => req<Figure[]>(`/api/books/${id}/figures`),
  markChapter: (id: string, idx: number, read: boolean) =>
    req(`/api/books/${id}/chapters/${idx}/read`, json({ read }, "PUT")),
  identify: (id: string) =>
    req<{
      title: string;
      author: string;
      cover: string | null;
      note?: string;
      online: { source: string; title: string; author: string } | null;
    }>(`/api/books/${id}/identify`, { method: "POST" }),
  usePageCover: (id: string) => req(`/api/books/${id}/cover/page`, { method: "POST" }),
  markBook: (id: string, read: boolean) => req(`/api/books/${id}/read`, json({ read }, "PUT")),
  overview: (id: string) => req<Record<string, string>>(`/api/books/${id}/overview`),
  search: (id: string, q: string, upto?: number) =>
    req<Passage[]>(`/api/books/${id}/search?q=${encodeURIComponent(q)}${upto !== undefined ? `&upto=${upto}` : ""}`),
  mentions: (id: string, name: string, upto?: number) =>
    req<Passage[]>(
      `/api/books/${id}/mentions?name=${encodeURIComponent(name)}${upto !== undefined ? `&upto=${upto}` : ""}`,
    ),
  ask: (id: string, question: string, upto_seq?: number, refresh = false) =>
    req<AskResult>(`/api/books/${id}/ask`, json({ question, upto_seq: upto_seq ?? null, refresh })),
  recap: (id: string) => req<Recap>(`/api/books/${id}/recap`),
  aiRecap: (id: string) => req<{ recap: string; provider: Provider }>(`/api/books/${id}/recap`, { method: "POST" }),
  knowledge: (id: string) => req<Knowledge>(`/api/books/${id}/knowledge`),
  buildKnowledge: (id: string) => req<{ started: boolean }>(`/api/books/${id}/knowledge`, { method: "POST" }),
  saveWord: (w: Partial<VocabWord> & { book_id: string; word: string; chapter?: number }) =>
    req<{ id: number; new: boolean }>("/api/vocab", json(w)),
  vocab: (bookId?: string) =>
    req<{ words: VocabWord[]; due: number }>(`/api/vocab${bookId ? `?book_id=${bookId}` : ""}`),
  dueWords: () => req<VocabWord[]>("/api/vocab/due"),
  review: (id: number, grade: Grade) => req<{ in: string }>(`/api/vocab/${id}/review`, json({ grade })),
  deleteWord: (id: number) => req(`/api/vocab/${id}`, { method: "DELETE" }),
  highlights: (id: string) => req<Highlight[]>(`/api/books/${id}/highlights`),
  addHighlight: (id: string, h: { seq: number; start: number; end: number; text: string; color: HlColor; note?: string }) =>
    req<{ id: number }>(`/api/books/${id}/highlights`, json(h)),
  editHighlight: (hid: number, p: { color?: HlColor; note?: string }) => req(`/api/highlights/${hid}`, json(p, "PATCH")),
  deleteHighlight: (hid: number) => req(`/api/highlights/${hid}`, { method: "DELETE" }),
  links: () => req<Links>("/api/links"),
  searchLibrary: (q: string) =>
    req<{ book_id: string; title: string; hits: Passage[] }[]>(`/api/search?q=${encodeURIComponent(q)}`),
  /** cacheOnly: only a previously saved answer (never calls an AI); result is null when there is none */
  define: (book_id: string, word: string, sentence: string, paragraph: string, refresh = false, cacheOnly = false) =>
    req<AIResult<Definition | null>>(
      "/api/ai/define",
      json({ book_id, word, sentence, paragraph, refresh, cache_only: cacheOnly }),
    ),
  checkWord: (bookId: string, word: string) =>
    req<{ id: number | null }>(`/api/vocab/check?book_id=${bookId}&word=${encodeURIComponent(word)}`),
  deleteAllWords: (bookId?: string) => req(`/api/vocab${bookId ? `?book_id=${bookId}` : ""}`, { method: "DELETE" }),
  explain: (book_id: string, mode: string, text: string, paragraph: string, lang: string, refresh = false) =>
    req<AIResult<string>>("/api/ai/explain", json({ book_id, mode, text, paragraph, lang, refresh })),
  summary: (id: string, idx: number) =>
    req<{ summary: Summary | null; provider: Provider }>(`/api/books/${id}/chapters/${idx}/summary`),
  makeSummary: (id: string, idx: number) =>
    req<{ summary: Summary; provider: Provider }>(`/api/books/${id}/chapters/${idx}/summary`, { method: "POST" }),
  status: () =>
    req<{
      gemini: { configured: boolean; model: string; rate_limited: boolean };
      ollama: { ok: boolean; model: string };
    }>("/api/status"),
};
export type ServerApi = typeof serverApi;
/** The Python backend, or this browser's own storage on the server-less site (SITE.md). */
export const api: ServerApi = LOCAL ? localApi : serverApi;

// addresses for <BookImg>
export const coverUrl = (id: string, v?: number) => (LOCAL ? `stored:${id}/cover` : `/api/books/${id}/cover`) + (v ? `?v=${v}` : "");
export const figureUrl = (id: string, fig: number) => (LOCAL ? `stored:${id}/figures/${fig}` : `/api/books/${id}/figures/${fig}`);
export const pageUrl = (id: string, page: number, w: number) =>
  LOCAL ? `stored:${id}/pages/${page}` : `/api/books/${id}/page/${page}?w=${w}`;

export const providerLabel = (p: Provider) =>
  p === "gemini" ? "Gemini" : p === "ollama" ? "Local model · may be less accurate" : p === "claude" ? "Claude" : "";
