/** Offline English dictionary (WordNet), looked up entirely in the browser.
 *  The PC serves small JSON shards (/api/dict/<first two letters>); the service worker keeps every shard it
 *  has seen, and "Download dictionary" in Settings stores all of them, so meanings work with no connection. */

import { LOCAL } from "./mode";

/** Served by the PC, or as plain files next to the server-less site. */
const shardUrl = (key: string) => (LOCAL ? `${import.meta.env.BASE_URL}dict/${key}.json` : `/api/dict/${key}`);

export type Sense = { pos: string; gloss: string; example: string; synonyms: string[] };
export type Entry = { word: string; base: string; senses: Sense[] };
type Shard = { w: Record<string, [string, string, string, string[]][]>; x: Record<string, string[]> };

/** Same rule as tools/build_dictionary.py. */
export function shardOf(word: string) {
  const s = word.toLowerCase().replace(/[^a-z]/g, "").slice(0, 2);
  return s.length === 2 ? s : s ? s + "_" : "__";
}

const shards = new Map<string, Promise<Shard | null>>();
function getShard(key: string) {
  let p = shards.get(key);
  if (!p) {
    p = fetch(shardUrl(key))
      .then((r) => (r.ok ? (r.json() as Promise<Shard>) : null))
      .catch(() => null);
    p.then((s) => !s && shards.delete(key)); // retry later (e.g. back online)
    shards.set(key, p);
  }
  return p;
}

// WordNet's "morphy" suffix rules, plus doubled consonants (running -> run) and -ies/-ied
const RULES: [string, string][] = [
  ["ies", "y"], ["ied", "y"], ["ses", "s"], ["xes", "x"], ["zes", "z"], ["ches", "ch"], ["shes", "sh"],
  ["men", "man"], ["es", "e"], ["es", ""], ["s", ""], ["ed", "e"], ["ed", ""], ["ing", "e"], ["ing", ""],
  ["er", ""], ["er", "e"], ["est", ""], ["est", "e"], ["ier", "y"], ["iest", "y"], ["ly", ""], ["ily", "y"],
];

function candidates(w: string): string[] {
  const out = [w];
  for (const [suf, rep] of RULES) {
    if (w.length > suf.length + 1 && w.endsWith(suf)) {
      const stem = w.slice(0, -suf.length);
      out.push(stem + rep);
      // stopped -> stop, running -> run, bigger -> big
      if (!rep && stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) out.push(stem.slice(0, -1));
    }
  }
  return [...new Set(out)];
}

function clean(raw: string) {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "") // surrounding punctuation
    .replace(/'s$/, "")
    .replace(/\s+/g, " ");
}

/** Look a word (or short phrase) up; null when the dictionary has nothing or isn't reachable. */
export async function lookup(raw: string): Promise<Entry | null> {
  const w = clean(raw);
  if (!w) return null;
  const tried = new Set<string>();
  const order: string[] = [];
  const own = await getShard(shardOf(w));
  for (const c of [...(own?.x[w] || []), ...candidates(w)]) if (!tried.has(c)) tried.add(c), order.push(c);
  if (w.includes("-")) order.push(w.replace(/-/g, " "), w.replace(/-/g, ""));
  for (const c of order) {
    const s = c === w ? own : await getShard(shardOf(c));
    const senses = s?.w[c];
    if (senses)
      return {
        word: w,
        base: c,
        senses: senses.map(([pos, gloss, example, synonyms]) => ({ pos, gloss, example, synonyms })),
      };
  }
  return null;
}

// ---------------------------------------------------------------- download for offline

const KEY = "marginalia.dictionary";
export const dictionaryDownloaded = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

export async function downloadDictionary(onProgress: (done: number, total: number) => void): Promise<{ failed: number }> {
  const index: { shards: string[] } = await fetch(shardUrl("index")).then((r) => {
    if (!r.ok) throw new Error(LOCAL ? "The dictionary couldn't be reached" : "The dictionary isn't built on the PC yet (run tools/build_dictionary.py)");
    return r.json();
  });
  const reg = await navigator.serviceWorker.ready;
  const sw = reg.active;
  if (!sw) throw new Error("Offline support is still starting — try again in a moment");
  const urls = ["index", ...index.shards].map(shardUrl);
  return new Promise((resolve) => {
    const on = (e: MessageEvent) => {
      const m = e.data || {};
      if (m.type !== "progress" || m.id !== "dictionary") return;
      onProgress(m.done, m.total);
      if (m.done >= m.total) {
        navigator.serviceWorker.removeEventListener("message", on);
        if (!m.failed)
          try {
            localStorage.setItem(KEY, new Date().toISOString());
          } catch {
            /* ignore */
          }
        resolve({ failed: m.failed });
      }
    };
    navigator.serviceWorker.addEventListener("message", on);
    sw.postMessage({ type: "download", id: "dictionary", urls });
  });
}
