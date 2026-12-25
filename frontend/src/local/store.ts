/** Everything the server-less site keeps in this browser (IndexedDB).
 *  Book content (books, blocks, images) comes from .marginalia files and can be added again at any time;
 *  what the reader makes (state, vocab, highlights) is kept separately, so removing a book never loses it. */
import type { Block, Chapter, Figure, HlColor, Knowledge, Provider, Summary } from "../api";

export type StoredBook = {
  id: string;
  book: { id: string; title: string; author: string; page_count: number; format: "pdf" | "epub"; page_labels: string[] };
  chapters: Chapter[];
  figures: Figure[];
  summaries: Record<string, { summary: Summary; provider: Provider }>;
  knowledge: Pick<Knowledge, "data" | "provider">;
  added_at: string;
  hash?: string; // of the book file's content, to notice a newer one
  version: number; // changes on every import, so covers refresh
};
export type LocalBlock = Block & { chapter_idx: number };
export type BookState = {
  id: string;
  title: string;
  author: string;
  renamed?: boolean;
  pos_chapter: number;
  pos_seq: number;
  pos_page: number;
  pos_updated_at: string | null;
  finished: number;
  read_marks: Record<string, boolean>;
  opened_at: string | null;
};
export type VocabRow = {
  id: number;
  book_id: string;
  word: string;
  word_key: string;
  base_form: string;
  part_of_speech: string;
  meaning: string;
  general: string;
  note: string;
  sentence: string;
  chapter_idx: number | null;
  seq: number | null;
  page: number | null;
  created_at: string;
  due_at: string;
  interval_days: number;
  ease: number;
  reps: number;
  lapses: number;
};
export type HighlightRow = {
  id: number;
  book_id: string;
  seq: number;
  start: number;
  end: number;
  text: string;
  color: HlColor;
  note: string;
  chapter_idx: number;
  page: number;
  created_at: string;
};

export type StoreName = "books" | "blocks" | "images" | "state" | "vocab" | "highlights" | "ai";

let opening: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open("marginalia", 2);
    r.onupgradeneeded = (e) => {
      const d = r.result;
      if (e.oldVersion < 2) d.createObjectStore("ai"); // question -> saved AI answer
      if (e.oldVersion >= 1) return;
      d.createObjectStore("books", { keyPath: "id" });
      d.createObjectStore("blocks"); // [book id, chapter] -> LocalBlock[]
      d.createObjectStore("images"); // [book id, "cover" | "figures/3" | "pages/7"] -> Blob
      d.createObjectStore("state", { keyPath: "id" });
      for (const s of ["vocab", "highlights"])
        d.createObjectStore(s, { keyPath: "id", autoIncrement: true }).createIndex("book", "book_id");
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => {
        r.result.close();
        opening = null;
      };
      resolve(r.result);
    };
    r.onerror = () => {
      opening = null;
      reject(new Error("this browser isn't letting the site store books (private window?)"));
    };
  }));
}

const wait = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

/** Run fn in one transaction; resolves once everything is safely written. fn may only await its own requests. */
export async function tx<T>(
  stores: StoreName[],
  mode: "readonly" | "readwrite",
  fn: (s: (name: StoreName) => IDBObjectStore, wait: <R>(r: IDBRequest<R>) => Promise<R>) => T | Promise<T>,
): Promise<T> {
  const t = (await open()).transaction(stores, mode);
  const done = new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onabort = t.onerror = () =>
      reject(
        t.error?.name === "QuotaExceededError"
          ? new Error("not enough free space on this device")
          : t.error || new Error("saving was interrupted"),
      );
  });
  done.catch(() => {}); // reported below; avoids an "unhandled" warning when fn itself fails
  let out: T;
  try {
    out = await fn((n) => t.objectStore(n), wait);
  } catch (e) {
    try {
      t.abort();
    } catch {
      /* already finished */
    }
    throw e;
  }
  await done;
  return out;
}

export const get = <T>(store: StoreName, key: IDBValidKey) =>
  tx([store], "readonly", (s, w) => w(s(store).get(key) as IDBRequest<T | undefined>));
export const all = <T>(store: StoreName, range?: IDBKeyRange) =>
  tx([store], "readonly", (s, w) => w(s(store).getAll(range) as IDBRequest<T[]>));
export const byBook = <T>(store: "vocab" | "highlights", bookId: string) =>
  tx([store], "readonly", (s, w) => w(s(store).index("book").getAll(bookId) as IDBRequest<T[]>));

/** Every key [bookId, ...] in the blocks / images stores. */
export const ofBook = (id: string) => IDBKeyRange.bound([id], [id, []]);

/** Change one record in place; does nothing when it doesn't exist. */
export const patch = <T>(store: StoreName, key: IDBValidKey, fn: (row: T) => void) =>
  tx([store], "readwrite", async (s, w) => {
    const row = (await w(s(store).get(key))) as T | undefined;
    if (!row) return false;
    fn(row);
    s(store).put(row);
    return true;
  });

// ---------------------------------------------------------------- pictures

const urls = new Map<string, Promise<string | null>>();
/** Object URL for a stored picture, e.g. ("abc", "figures/3"). */
export function imageUrl(bookId: string, name: string): Promise<string | null> {
  const k = `${bookId}/${name}`;
  let p = urls.get(k);
  if (!p) {
    p = get<Blob>("images", [bookId, name]).then((b) => (b ? URL.createObjectURL(b) : null));
    p.then((u) => u === null && urls.delete(k)).catch(() => urls.delete(k));
    urls.set(k, p);
  }
  return p;
}
export function forgetImages(bookId: string) {
  for (const [k, p] of urls)
    if (k.startsWith(bookId + "/")) {
      urls.delete(k);
      p.then((u) => u && URL.revokeObjectURL(u)).catch(() => {});
    }
}
