/** People, timeline, terms and places of a book, collected chapter by chapter with Gemini (knowledge.py: build_knowledge). */
import type { Chapter, Knowledge, Passage, Person, Place, Term, TimelineEvent } from "../api";
import { cached, complete, parseJson } from "./gemini";
import { extractPrompt } from "./prompts";

type Data = NonNullable<Knowledge["data"]>;
type Found = {
  people?: { name?: string; description?: string }[];
  events?: { date?: string; year?: number | string; event?: string; anchor?: string }[];
  terms?: { term?: string; definition?: string }[];
  places?: { name?: string; description?: string; lat?: number | string; lon?: number | string }[];
};
const str = (x: unknown) => (typeof x === "string" ? x.trim() : "");
const list = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x.filter((v) => v && typeof v === "object") : []);

export async function collect(
  book: { id: string; hash: string; title: string },
  chapters: { chapter: Chapter; text: string }[],
  find: { mentions: (name: string) => Passage[]; inChapter: (q: string, chapter: number) => Passage | undefined },
  onStep: (done: number) => void,
): Promise<Data> {
  const people = new Map<string, Person>();
  const places = new Map<string, Place>();
  const terms = new Map<string, Term>();
  const events: (TimelineEvent & { anchor: string })[] = [];
  let done = 0;
  for (const { chapter: c, text } of chapters) {
    if (text.split(/\s+/).length >= 60) {
      // each chapter's answer is kept, so an interrupted run continues where it stopped
      const { result: d, cached: had } = await cached<Found>(["extract", 1, book.id, book.hash, c.idx], false, async () => {
        const found = parseJson<Found>(await complete(extractPrompt(book.title, c.title, text), { json: true, seconds: 90 }));
        if (found._raw) throw new Error("Gemini's answer for one chapter wasn't readable. Press the button to continue from there.");
        return found;
      });
      for (const p of list(d.people)) {
        const name = str(p.name);
        if (!name) continue;
        const e = people.get(name.toLowerCase()) || { name, description: "", chapters: [] };
        if (str(p.description).length > e.description.length) e.description = str(p.description);
        if (!e.chapters.includes(c.idx)) e.chapters.push(c.idx);
        people.set(name.toLowerCase(), e);
      }
      for (const e of list(d.events)) {
        const year = Number.parseInt(String(e.year), 10);
        if (Number.isFinite(year)) events.push({ date: str(e.date) || String(year), year, event: str(e.event), anchor: str(e.anchor), chapter: c.idx });
      }
      for (const t of list(d.terms)) {
        const term = str(t.term);
        if (term && !terms.has(term.toLowerCase())) terms.set(term.toLowerCase(), { term, definition: str(t.definition), chapter: c.idx });
      }
      for (const p of list(d.places)) {
        const name = str(p.name);
        const lat = Number.parseFloat(String(p.lat));
        const lon = Number.parseFloat(String(p.lon));
        if (!name || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) continue;
        const e = places.get(name.toLowerCase()) || { name, description: str(p.description), lat, lon, chapters: [] };
        if (!e.chapters.includes(c.idx)) e.chapters.push(c.idx);
        places.set(name.toLowerCase(), e);
      }
      if (!had) await new Promise((r) => setTimeout(r, 500)); // gentle with the free limit per minute
    }
    onStep(++done);
  }

  const seen = new Set<string>();
  const timeline = events.filter((e) => {
    const k = e.year + e.event.toLowerCase().replace(/[^a-z]/g, "").slice(0, 40);
    return !seen.has(k) && seen.add(k);
  });
  const often = (a: { name: string; chapters: number[] }, b: { name: string; chapters: number[] }) =>
    b.chapters.length - a.chapters.length || a.name.localeCompare(b.name);
  const data: Data = {
    people: [...people.values()].sort(often),
    timeline,
    glossary: [...terms.values()].sort((a, b) => a.term.localeCompare(b.term)),
    places: [...places.values()].sort(often),
  };
  // where each one is in the book
  for (const e of timeline) {
    const q = e.anchor || e.date;
    const hit = find.inChapter(`"${q.replace(/"/g, "")}"`, e.chapter) || find.inChapter(q, e.chapter);
    const start = chapters.find((c) => c.chapter.idx === e.chapter)!.chapter;
    Object.assign(e, hit ? { seq: hit.seq, page: hit.page, label: hit.label } : { seq: start.start_seq, page: start.start_page });
  }
  for (const [items, name] of [
    [data.people, (x: unknown) => (x as Person).name],
    [data.places || [], (x: unknown) => (x as Place).name],
    [data.glossary, (x: unknown) => (x as Term).term],
  ] as const)
    for (const x of items) {
      const hits = find.mentions(name(x));
      if (hits.length)
        Object.assign(x, { seq: hits[0].seq, page: hits[0].page, label: hits[0].label, seq_chapter: hits[0].chapter, mention_count: hits.length });
    }
  return data;
}
