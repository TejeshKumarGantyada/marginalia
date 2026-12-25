import { useEffect, useState } from "react";

export type Theme = "light" | "sepia" | "dark";
export type Layout = "paged" | "spread" | "scroll";
export type Settings = {
  layout: Layout; // one page, two pages side by side, or continuous scrolling
  theme: Theme;
  fontSize: number;
  font: "serif" | "sans";
  lineHeight: number;
  lang: string; // language for explain / simplify answers
  translateTo: string;
  voice: string; // read-aloud voice name ("" = automatic)
  rate: number; // read-aloud speed
  pageTurn: "curl" | "slide" | "none"; // page-turn animation in the paged layouts
};

export const LANGUAGES = [
  "English", "Hindi", "Telugu", "Tamil", "Kannada", "Malayalam", "Bengali", "Marathi",
  "Gujarati", "Odia", "Punjabi", "Urdu", "Assamese", "Nepali", "Sanskrit",
  "French", "German", "Spanish", "Japanese", "Chinese (Simplified)", "Arabic",
];

const DEFAULTS: Settings = { layout: "paged", theme: "light", fontSize: 19, font: "serif", lineHeight: 1.7, lang: "English", translateTo: "Hindi", voice: "", rate: 1, pageTurn: "curl" };
const KEY = "marginalia.settings";

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    /* storage unavailable */
  }
  return DEFAULTS;
}

let current = load();
const listeners = new Set<(s: Settings) => void>();

export function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  const color = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color || "#f7f3ea");
}
applyTheme(current.theme);

export function useSettings(): [Settings, (patch: Partial<Settings>) => void] {
  const [s, setS] = useState(current);
  useEffect(() => {
    listeners.add(setS);
    return () => void listeners.delete(setS);
  }, []);
  const update = (patch: Partial<Settings>) => {
    current = { ...current, ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(current));
    } catch {
      /* ignore */
    }
    if (patch.theme) applyTheme(patch.theme);
    listeners.forEach((l) => l(current));
  };
  return [s, update];
}
