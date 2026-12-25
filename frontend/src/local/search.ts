/** Paragraph search in the browser, behaving like the backend's SQLite FTS5 index
 *  (porter stemming, accents ignored, "phrases", best matches first). */
import type { Passage } from "../api";
import type { LocalBlock } from "./store";

const STOP = new Set(
  `a an the of to in on for and or but is are was were be been being do does did what who whom whose which
when where why how this that these those it its as at by from with about into than then so such not no can could would
should will shall may might i me my we our you your he she they them his her their there here tell explain book author
says say said mean means meaning chapter please also any all some more most much many one`.split(/\s+/),
);

export const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// ---------------------------------------------------------------- Porter stemmer (Porter, 1980)
const C = "[^aeiou][^aeiouy]*";
const V = "[aeiouy][aeiou]*";
const M0 = new RegExp(`^(${C})?${V}${C}`); // measure > 0
const M1 = new RegExp(`^(${C})?${V}${C}(${V})?$`); // measure = 1
const M2 = new RegExp(`^(${C})?${V}${C}${V}${C}`); // measure > 1
const HAS_V = new RegExp(`^(${C})?[aeiouy]`);
const CVC = new RegExp(`^${C}[aeiouy][^aeiouwxy]$`);
const STEP2: Record<string, string> = {
  ational: "ate", tional: "tion", enci: "ence", anci: "ance", izer: "ize", bli: "ble", alli: "al", entli: "ent",
  eli: "e", ousli: "ous", ization: "ize", ation: "ate", ator: "ate", alism: "al", iveness: "ive", fulness: "ful",
  ousness: "ous", aliti: "al", iviti: "ive", biliti: "ble", logi: "log",
};
const STEP3: Record<string, string> = { icate: "ic", ative: "", alize: "al", iciti: "ic", ical: "ic", ful: "", ness: "" };
const RE2 = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/;
const RE3 = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/;
const RE4 = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/;

const stems = new Map<string, string>();
export function stem(w: string): string {
  let s = stems.get(w);
  if (s === undefined) {
    s = w.length > 2 && /^[a-z]+$/.test(w) ? porter(w) : w;
    if (stems.size > 60000) stems.clear();
    stems.set(w, s);
  }
  return s;
}
function porter(w: string): string {
  const y = w[0] === "y";
  if (y) w = "Y" + w.slice(1);
  if (/(ss|i)es$/.test(w)) w = w.slice(0, -2);
  else if (/[^s]s$/.test(w)) w = w.slice(0, -1);
  let m: RegExpMatchArray | null;
  if ((m = w.match(/^(.+?)eed$/))) {
    if (M0.test(m[1])) w = w.slice(0, -1);
  } else if ((m = w.match(/^(.+?)(ed|ing)$/)) && HAS_V.test(m[1])) {
    w = m[1];
    if (/(at|bl|iz)$/.test(w)) w += "e";
    else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
    else if (CVC.test(w)) w += "e";
  }
  if ((m = w.match(/^(.+?)y$/)) && HAS_V.test(m[1])) w = m[1] + "i";
  if ((m = w.match(RE2)) && M0.test(m[1])) w = m[1] + STEP2[m[2]];
  if ((m = w.match(RE3)) && M0.test(m[1])) w = m[1] + STEP3[m[2]];
  if ((m = w.match(RE4))) {
    if (M2.test(m[1])) w = m[1];
  } else if ((m = w.match(/^(.+?[st])ion$/)) && M2.test(m[1])) w = m[1];
  if ((m = w.match(/^(.+?)e$/)) && (M2.test(m[1]) || (M1.test(m[1]) && !CVC.test(m[1])))) w = m[1];
  if (/ll$/.test(w) && M2.test(w)) w = w.slice(0, -1);
  return y ? "y" + w.slice(1) : w;
}

// ---------------------------------------------------------------- matching
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
type Tok = { t: string; a: number; b: number };
function tokens(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(WORD)) out.push({ t: stem(fold(m[0])), a: m.index, b: m.index + m[0].length });
  return out;
}
const words = (s: string) => (fold(s).match(WORD) || []) as string[];

/** Paragraph text without accents, cached with the blocks so repeated searches are quick. */
export type Searchable = { blocks: LocalBlock[]; folded: string[]; avg: number };
export function searchable(blocks: LocalBlock[]): Searchable {
  const b = blocks.filter((x) => x.kind !== "page" && x.text);
  const folded = b.map((x) => fold(x.text));
  return { blocks: b, folded, avg: folded.reduce((n, t) => n + t.length, 0) / Math.max(1, b.length) };
}

function snippet(text: string, toks: Tok[], hits: [number, number][]): string {
  const from = Math.max(0, Math.min(hits[0][0] - 8, toks.length - 28));
  const to = Math.min(toks.length, from + 28);
  let out = from > 0 ? "…" : "";
  let at = from > 0 ? toks[from].a : 0;
  for (const [i, j] of hits) {
    if (i < from || j > to || toks[i].a < at) continue;
    out += text.slice(at, toks[i].a) + "[[" + text.slice(toks[i].a, toks[j - 1].b) + "]]";
    at = toks[j - 1].b;
  }
  return out + (to < toks.length ? text.slice(at, toks[to - 1].b) + "…" : text.slice(at));
}

function run(s: Searchable, phrases: string[][], needAll: boolean, upto?: number) {
  // a stem can differ from the word in its last letters only, so its beginning is a quick first filter
  const heads = phrases.map((p) => p.map((t) => t.slice(0, Math.max(1, t.length - 2))));
  const found: { i: number; tf: number[]; toks: Tok[]; hits: [number, number][] }[] = [];
  const df = phrases.map(() => 0);
  s.folded.forEach((text, i) => {
    if (upto !== undefined && s.blocks[i].seq > upto) return;
    const maybe = heads.map((h) => h.every((x) => text.includes(x)));
    if (needAll ? !maybe.every(Boolean) : !maybe.some(Boolean)) return;
    const toks = tokens(s.blocks[i].text);
    const hits: [number, number][] = [];
    const tf = phrases.map((p, k) => {
      if (!maybe[k]) return 0;
      let n = 0;
      for (let j = 0; j + p.length <= toks.length; j++)
        if (p.every((t, d) => toks[j + d].t === t)) {
          n++;
          hits.push([j, j + p.length]);
        }
      if (n) df[k]++;
      return n;
    });
    if (needAll ? tf.every(Boolean) : tf.some(Boolean)) found.push({ i, tf, toks, hits: hits.sort((a, b) => a[0] - b[0]) });
  });
  const N = s.blocks.length;
  const idf = df.map((n) => Math.max(1e-6, Math.log((N - n + 0.5) / (n + 0.5))));
  return found
    .map((f) => {
      const norm = 1.2 * (0.25 + (0.75 * s.folded[f.i].length) / s.avg);
      return { ...f, score: f.tf.reduce((sum, n, k) => sum + (idf[k] * n * 2.2) / (n + norm), 0) };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i);
}

/** Quoted text = exact phrase; otherwise paragraphs with all the words first, then with any of them. */
export function search(s: Searchable, q: string, label: (page: number) => string, limit = 20, upto?: number): Passage[] {
  const quoted = [...q.matchAll(/["“”]([^"“”]+)["“”]/g)].map((m) => words(m[1]).map(stem)).filter((p) => p.length);
  let passes: [string[][], boolean][];
  if (quoted.length) passes = [[quoted, true]];
  else {
    const every = words(q);
    const useful = every.filter((w) => !STOP.has(w) && w.length > 1);
    const list = [...new Set((useful.length ? useful : every).map(stem))].map((w) => [w]);
    if (!list.length) return [];
    passes = list.length > 1 ? [[list, true], [list, false]] : [[list, true]];
  }
  const seen = new Set<number>();
  const out: Passage[] = [];
  for (const [phrases, needAll] of passes) {
    for (const r of run(s, phrases, needAll, upto).slice(0, limit)) {
      const b = s.blocks[r.i];
      if (seen.has(b.seq)) continue;
      seen.add(b.seq);
      out.push({ seq: b.seq, page: b.page, chapter: b.chapter_idx, label: label(b.page), snippet: snippet(b.text, r.toks, r.hits) });
    }
    if (out.length >= Math.min(limit, 6)) break;
  }
  return out.slice(0, limit);
}

/** First mention per page of a person / term (full name, else surname), in reading order. */
export function mentions(s: Searchable, name: string, label: (page: number) => string, upto?: number): Passage[] {
  const clean = name.replace(/["“”]/g, "").trim();
  let hits = search(s, `"${clean}"`, label, Infinity, upto);
  if (!hits.length && /\s/.test(clean)) hits = search(s, `"${clean.split(/\s+/).pop()}"`, label, Infinity, upto);
  const pages = new Map<number, Passage>();
  for (const h of hits.sort((a, b) => a.seq - b.seq)) if (!pages.has(h.page)) pages.set(h.page, h);
  return [...pages.values()];
}
