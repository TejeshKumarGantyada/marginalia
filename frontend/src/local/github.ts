/** Books in the reader's own private GitHub repo (uploaded by tools/publish_books.py).
 *  The read-only key is kept in this browser and sent to GitHub only. */
import { addBook } from "./api";
import { geminiKey, keepGeminiKey } from "./gemini";
import { forgetImages, get, tx } from "./store";

const API: string = import.meta.env.VITE_GITHUB_API || "https://api.github.com"; // changed only for testing
const KEY = "marginalia.github";
const LIST = "marginalia.github.library";

export type Connection = { repo: string; token: string; gemini?: string }; // gemini: only inside a setup code
export type RemoteBook = {
  id: string;
  title: string;
  author: string;
  page_count: number;
  file: string;
  size: number;
  hash: string;
  cover: boolean;
};

const read = <T>(k: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(k) || "null");
  } catch {
    return null;
  }
};
export const connection = () => read<Connection>(KEY);
/** The list as last seen, so the shelf also shows without a connection. */
export const savedLibrary = () => read<RemoteBook[]>(LIST) || [];

/** Everything another device needs, as one line to copy. Contains the GitHub key, and the Gemini key when there is one. */
export const setupCode = (c: Connection) => "marginalia1." + btoa(JSON.stringify([c.repo, c.token, geminiKey()])).replace(/=+$/, "");

/** What was typed into the form -> a connection. Accepts name/repo, a GitHub address, or a setup code. */
export function parseConnection(where: string, token: string): Connection {
  const text = where.trim();
  if (text.startsWith("marginalia1.")) {
    try {
      const [repo, key, gemini] = JSON.parse(atob(text.slice(12)));
      return { ...parseConnection(String(repo), String(key)), gemini: gemini ? String(gemini) : undefined };
    } catch {
      throw new Error("That setup code is incomplete. Copy it again on the other device.");
    }
  }
  const m = text.match(/^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (!m) throw new Error("Write the repo as yourname/marginalia-books.");
  if (!/^[\x21-\x7e]+$/.test(token.trim())) throw new Error(token.trim() ? "That key has characters a GitHub key can't have." : "Paste your GitHub key too.");
  return { repo: m[1], token: token.trim() };
}

async function request(c: Connection, path: string): Promise<Response> {
  const url = `${API}/repos/${c.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  let r: Response;
  try {
    r = await fetch(url, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github.raw+json", Authorization: `Bearer ${c.token}` },
    });
  } catch {
    throw new Error("Couldn't reach GitHub. Check your internet connection.");
  }
  if (r.ok) return r;
  if (r.status === 401) throw new Error("GitHub didn't accept the key. It may have expired or been copied incompletely.");
  if (r.status === 404)
    throw new Error(
      path === "library.json"
        ? "No library found there. Check the repo name, that the key has access to that repo, and that you've uploaded your books."
        : "This book isn't in your GitHub repo any more.",
    );
  if (r.status === 403 || r.status === 429)
    throw new Error("GitHub refused: the key may lack “Contents: read” access, or there were too many requests. Try again in a while.");
  throw new Error(`GitHub had a problem (${r.status}). Try again later.`);
}

export async function fetchLibrary(c: Connection): Promise<RemoteBook[]> {
  const j = await (await request(c, "library.json")).json().catch(() => null);
  if (j?.format !== "marginalia-library" || !Array.isArray(j.books)) throw new Error("The repo's library.json isn't readable. Upload your books again.");
  return j.books;
}

/** Checks the connection by reading the library, then remembers both. */
export async function connect(c: Connection): Promise<RemoteBook[]> {
  const books = await fetchLibrary(c);
  localStorage.setItem(KEY, JSON.stringify({ repo: c.repo, token: c.token }));
  if (c.gemini) keepGeminiKey(c.gemini);
  localStorage.setItem(LIST, JSON.stringify(books));
  return books;
}
export async function refreshLibrary(): Promise<RemoteBook[]> {
  const c = connection();
  return c ? connect(c) : [];
}
export function disconnect() {
  localStorage.removeItem(KEY);
  localStorage.removeItem(LIST);
}

/** Address (for <BookImg>) of a cover of a book that isn't on this device; fetched once, then kept. */
export async function remoteCover(b: RemoteBook): Promise<string | null> {
  const name = `shelf-${b.hash || "0"}`;
  const at = `stored:${b.id}/${name}`;
  if (!b.cover) return null;
  if (await get<Blob>("images", [b.id, name])) return at;
  const c = connection();
  if (!c) return null;
  const bytes = await (await request(c, `covers/${b.id}.jpg`)).arrayBuffer();
  await tx(["images"], "readwrite", (s) => void s("images").put(new Blob([bytes], { type: "image/jpeg" }), [b.id, name]));
  forgetImages(b.id);
  return at;
}

export async function download(b: RemoteBook, onProgress: (part: number) => void): Promise<void> {
  const c = connection();
  if (!c) throw new Error("Connect your GitHub repo first.");
  const r = await request(c, b.file);
  const parts: BlobPart[] = [];
  let got = 0;
  try {
    const reader = r.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress(Math.min(1, got / b.size));
    }
  } catch {
    throw new Error("The connection was lost. Try again.");
  }
  await addBook(new Blob(parts), b.id);
}
