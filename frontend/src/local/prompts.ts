/** What Gemini is asked: the same wording as the PC version (backend/app/ai.py and knowledge.py). Keep them alike. */

function clip(text: string, around: string, limit = 1800) {
  if (text.length <= limit) return text;
  const from = Math.max(0, Math.max(text.indexOf(around), 0) - limit / 2);
  return (from ? "…" : "") + text.slice(from, from + limit) + "…";
}

export const definePrompt = (title: string, word: string, sentence: string, paragraph: string) => `Book: "${title}"
Passage (context):
"""${clip(paragraph, sentence)}"""

Sentence: "${sentence}"
The reader tapped: "${word}"

Explain what "${word}" means exactly as it is used in this sentence. Reply with JSON only, using these keys:
- "word": the tapped word
- "base_form": its dictionary form
- "part_of_speech": e.g. noun, verb, adjective, proper noun
- "kind": one of "word", "person", "place", "organization", "event", "term"
- "meaning_in_context": 1-2 plain sentences on what it means HERE, in this sentence
- "general_meaning": its usual dictionary meaning in a few words, or "" if the same as above
- "note": short extra help if useful: who a person was, background for a historical or scientific term, or the idiom/phrase the word is part of (e.g. "raise the siege" = end the siege). "" if nothing to add.
For people, places and events use general knowledge plus this passage, but do not reveal what happens later in a novel.`;

const MODES: Record<string, (lang: string) => string> = {
  simplify: (lang) =>
    `Rewrite the selected text in simple, everyday ${lang} that a 12-year-old could follow. Keep the full meaning, replace hard words and long sentences, and keep it about the same length or shorter. Output only the rewritten text.`,
  explain: (lang) =>
    `Explain the selected text to the reader in ${lang}: what it says, what it means, and any background (historical, scientific or cultural) needed to understand it. Use the surrounding passage for context. Keep it short: 3-6 sentences, or a few bullet points if that is clearer. Do not reveal later plot events of a novel.`,
  translate: (lang) =>
    `Translate the selected text into ${lang}. Keep the meaning and tone, and write natural ${lang}, not word-for-word. Output only the translation.`,
};

export function explainPrompt(mode: string, title: string, text: string, paragraph: string, lang: string) {
  if (!MODES[mode]) throw new Error(`Unknown mode ${mode}`);
  const context =
    paragraph && paragraph.length > text.length + 40 ? `Surrounding passage (context only):\n"""${clip(paragraph, text.slice(0, 60))}"""\n\n` : "";
  return `Book: "${title}"\n${context}Selected text:\n"""${text}"""\n\n${MODES[mode](lang)}\nUse Markdown only for bullets or bold.`;
}

export const summaryPrompt = (title: string, chapter: string, text: string) => `Book: "${title}"
Chapter: "${chapter}"

Chapter text:
"""${text.slice(0, 600_000)}"""

Reply with JSON only, using these keys:
- "short": a 2-3 sentence overview of the chapter
- "key_points": 4-8 key points (main ideas, arguments, events, discoveries, important dates), each one sentence
- "detailed": a fuller summary in 3-6 short paragraphs (Markdown allowed)
- "people": names of the important people in this chapter (may be empty)
- "terms": important terms or concepts introduced, each as "term: short definition" (may be empty)`;

export const askPrompt = (title: string, question: string, passages: { label: string; chapter: string; text: string }[], onlyRead: boolean) =>
  `You are answering a reader's question about the book "${title}".
${
  onlyRead
    ? "The reader has only read up to a certain point; these passages come only from that part, so do not reveal anything beyond them.\n"
    : ""
}Passages from the book (numbered):

${passages.map((p, i) => `[${i + 1}] (page ${p.label}, "${p.chapter}")\n${p.text.slice(0, 1100)}`).join("\n") || "(no matching passages were found)"}

Question: ${question}

Answer using the passages. Cite them inline like [2] or [1][4] right after the claims they support.
If the passages do not answer the question, say so plainly; you may then add brief general background,
clearly labelled "Background (not from the book):". Attribute opinions to the author ("the author argues…").
Keep it concise: a short paragraph or a few bullets. Use Markdown only for bullets or bold.`;

export const recapPrompt = (title: string, before: string, chapter: string, text: string) => `The reader is returning to the book "${title}" after a break.
Earlier chapters, briefly:
${before || "(none)"}

The current chapter "${chapter}" so far (up to where they stopped):
"""${text.slice(-24_000)}"""

Write a short "Previously…" recap so they can continue reading: 3-5 bullets on the most important points so far
(main argument, people, events, dates), then one line starting "You stopped at:" describing the exact point they
reached. Only use the text above; never reveal anything that comes later. Attribute claims to the author.`;

export const extractPrompt = (title: string, chapter: string, text: string) => `Book: "${title}"
Chapter: "${chapter}"

Chapter text:
"""${text.slice(0, 60_000)}"""

Reply with JSON only:
{"people": [{"name": "full name as commonly known", "description": "who they are and their role in this chapter, one sentence"}],
 "events": [{"date": "date as written, e.g. '19 January 1990' or '1669'", "year": 1990, "event": "what happened, one sentence", "anchor": "a short exact phrase or number from the text near this event"}],
 "terms": [{"term": "term or concept", "definition": "plain-English definition as used in this book"}],
 "places": [{"name": "place name as in the text", "description": "why it matters in this chapter, one sentence", "lat": 28.61, "lon": 77.21}]}
Include only real people (not groups), only events with a date or year (year must be a number, negative for BCE),
only terms a general reader may not know, and only real geographic places (cities, regions, sites, rivers)
with their approximate latitude/longitude. Up to 25 people, 25 events, 20 terms, 20 places.`;
