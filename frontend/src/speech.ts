/** Helpers for read-aloud (browser speech synthesis; free and offline on most devices). */
import { useEffect, useState } from "react";

/** Voices load asynchronously in most browsers: re-render when they arrive. */
export function useVoices() {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => englishVoices());
  useEffect(() => {
    if (!speechSupported()) return;
    const on = () => setVoices(englishVoices());
    speechSynthesis.addEventListener("voiceschanged", on);
    on();
    return () => speechSynthesis.removeEventListener("voiceschanged", on);
  }, []);
  return voices;
}

export type Sentence = { start: number; end: number; text: string };

export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  const Seg = (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Seg) {
    for (const s of new Seg("en", { granularity: "sentence" }).segment(text)) {
      const t = s.segment.trim();
      if (t) out.push({ start: s.index, end: s.index + s.segment.length, text: t });
    }
  } else {
    const re = /[^.!?]+[.!?]*\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) if (m[0].trim()) out.push({ start: m.index, end: m.index + m[0].length, text: m[0].trim() });
  }
  // merge very short pieces ("c.", "St.") into the following sentence so speech flows
  const merged: Sentence[] = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.text.length < 25) {
      prev.end = s.end;
      prev.text = text.slice(prev.start, s.end).trim();
    } else merged.push({ ...s });
  }
  return merged;
}

/** DOM Range covering characters [start, end) of root's text (works across highlight marks). */
export function rangeFor(root: Node, start: number, end: number): Range | null {
  const r = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let pos = 0;
  let started = false;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.textContent?.length || 0;
    if (!started && start <= pos + len) {
      r.setStart(n, Math.max(0, start - pos));
      started = true;
    }
    if (started && end <= pos + len) {
      r.setEnd(n, Math.max(0, end - pos));
      return r;
    }
    pos += len;
  }
  return started ? r : null;
}

export function setSpeakHighlight(range: Range | null) {
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const H = (window as unknown as { Highlight?: new (r: Range) => unknown }).Highlight;
  if (!reg || !H) return;
  if (range) reg.set("speak", new H(range));
  else reg.delete("speak");
}

export const speechSupported = () => typeof window !== "undefined" && "speechSynthesis" in window;

/** English voices first (Indian English preferred), then the rest. */
export function englishVoices(): SpeechSynthesisVoice[] {
  if (!speechSupported()) return [];
  const all = speechSynthesis.getVoices();
  const score = (v: SpeechSynthesisVoice) =>
    (v.lang.startsWith("en") ? 0 : 10) + (v.lang === "en-IN" ? -3 : v.lang === "en-GB" ? -1 : 0) + (v.localService ? 0 : 1);
  return [...all].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
}
