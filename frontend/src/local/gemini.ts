/** AI answers on the server-less site: Google's Gemini, asked straight from the browser with the reader's own free key.
 *  The key is kept in this browser and sent to Google only. Prompts and models are the same as backend/app/ai.py. */
import { get, tx } from "./store";

const API: string = import.meta.env.VITE_GEMINI_API || "https://generativelanguage.googleapis.com"; // changed only for testing
const KEY = "marginalia.gemini";
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.5-flash"]; // later ones when the first is busy
const SYSTEM =
  "You are Marginalia, a patient reading companion built into an e-reader. " +
  "Be accurate, concise and plain-spoken. Never invent facts; if unsure, say so briefly.";

export const geminiKey = () => localStorage.getItem(KEY) || "";
export const forgetGeminiKey = () => localStorage.removeItem(KEY);
export const keepGeminiKey = (key: string) => localStorage.setItem(KEY, key);

const badKey = (status: number, text: string) => status === 401 || status === 403 || (status === 400 && /api.?key/i.test(text));

/** Checks the key without using any of the free answers, then remembers it. */
export async function saveGeminiKey(typed: string) {
  const key = typed.trim();
  if (!/^[\x21-\x7e]{20,}$/.test(key)) throw new Error("That doesn't look like a complete Gemini key. Copy it again.");
  let r: Response;
  try {
    r = await fetch(`${API}/v1beta/models?pageSize=1`, { cache: "no-store", headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Couldn't reach Google. Check your internet connection.");
  }
  if (!r.ok) {
    if (badKey(r.status, await r.text())) throw new Error("Google didn't accept this key. Copy it again, or make a new one.");
    if (r.status !== 429) throw new Error(`Google had a problem (${r.status}). Try again later.`);
  }
  keepGeminiKey(key);
}

// ---------------------------------------------------------------- asking

class Busy extends Error {}
const busyUntil = new Map<string, number>();
let limitedUntil = 0;
export const rateLimited = () => Date.now() < limitedUntil;
export const model = MODELS[0];

type Options = { json?: boolean; seconds?: number };

async function one(name: string, prompt: string, { json, seconds = 20 }: Options): Promise<string> {
  const config = { temperature: 0.3, ...(json && { responseMimeType: "application/json" }) };
  const post = (generationConfig: object) =>
    fetch(`${API}/v1beta/models/${name}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey() },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig,
      }),
      signal: AbortSignal.timeout(seconds * 1000),
    });
  let r: Response;
  let body: string;
  try {
    r = await post({ ...config, thinkingConfig: { thinkingBudget: 0 } });
    body = await r.text();
    if (r.status === 400 && !badKey(400, body)) {
      r = await post(config); // some models reject a thinking budget
      body = await r.text();
    }
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new Busy("Gemini took too long to answer");
    throw new Error("Couldn't reach Gemini. Check your internet connection.");
  }
  if (r.status === 429) throw new Busy("limit");
  if (badKey(r.status, body)) throw new Error("Google didn't accept your Gemini key. Enter it again under “AI answers” in the library.");
  if (!r.ok) throw new Busy("Gemini is busy right now");
  let parts: { text?: string; thought?: boolean }[] | undefined;
  try {
    parts = JSON.parse(body).candidates?.[0]?.content?.parts;
  } catch {
    throw new Busy("Gemini's answer was cut off");
  }
  const text = (parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
  if (!text.trim()) throw new Error("Gemini gave no answer to this (it may have been blocked).");
  return text;
}

export async function complete(prompt: string, options: Options = {}): Promise<string> {
  if (!geminiKey()) throw new Error("AI answers need your free Gemini key. Add it under “AI answers” at the bottom of the library, or in Reading settings.");
  const late = (m: string) => Number((busyUntil.get(m) || 0) > Date.now());
  let limited = 0;
  let last = "";
  for (const m of [...MODELS].sort((a, b) => late(a) - late(b))) {
    try {
      return await one(m, prompt, options);
    } catch (e) {
      if (!(e instanceof Busy)) throw e;
      last = e.message;
      if (last === "limit") limited++;
      busyUntil.set(m, Date.now() + 300_000);
    }
  }
  if (limited === MODELS.length) limitedUntil = Date.now() + 60_000;
  throw new Error(
    limited ? "Gemini's free limit is reached for now. Wait a minute and try again; the daily limit resets overnight." : `${last}. Please try again in a moment.`,
  );
}

export function parseJson<T extends object>(text: string): T & { _raw?: string } {
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  for (const s of [t, t.match(/\{[\s\S]*\}/)?.[0]]) {
    try {
      const v = JSON.parse(s || "");
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {
      /* try the next one */
    }
  }
  return { _raw: text.trim() } as T & { _raw: string };
}

// ---------------------------------------------------------------- answers are kept, so the same question is asked once

export type Saved<T> = { value: T; provider: "gemini" };
export const savedAnswer = async <T>(key: unknown[]) => (await get<Saved<T>>("ai", JSON.stringify(key)))?.value;
export const keepAnswer = <T>(key: unknown[], value: T) =>
  tx(["ai"], "readwrite", (s) => void s("ai").put({ value, provider: "gemini" } satisfies Saved<T>, JSON.stringify(key)));

export async function cached<T>(key: unknown[], refresh: boolean, make: () => Promise<T>): Promise<{ result: T; cached: boolean }> {
  const old = refresh ? undefined : await savedAnswer<T>(key);
  if (old !== undefined) return { result: old, cached: true };
  const result = await make();
  await keepAnswer(key, result).catch(() => {}); // a full disk shouldn't hide the answer
  return { result, cached: false };
}
