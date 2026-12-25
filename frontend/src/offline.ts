/** Offline reading: a service worker caches downloaded books so they open without the PC.
 *  Browsers only allow this on HTTPS addresses (or localhost) — see PHONE.md for the free Tailscale setup. */
import { useEffect, useState } from "react";
import { pageUrl, type BookDetail, type Block } from "./api";

const KEY = "marginalia.offline";

export const offlineSupported = () => "serviceWorker" in navigator && window.isSecureContext;

export function registerServiceWorker() {
  if (!offlineSupported()) return;
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
  navigator.storage?.persist?.().catch(() => {}); // ask that books and highlights are not cleared when the phone runs low on space
  // the very first visit loads the app before the worker is in charge: hand it those files so the app opens offline too
  navigator.serviceWorker.ready
    .then((reg) => {
      const urls = [...document.querySelectorAll<HTMLElement>("script[src], link[rel=stylesheet]")]
        .map((el) => (el as HTMLScriptElement).src || (el as HTMLLinkElement).href)
        .filter((u) => u.startsWith(location.origin));
      reg.active?.postMessage({ type: "app", urls });
    })
    .catch(() => {});
}

type Saved = Record<string, { at: string; pages: boolean }>;
function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch {
    return {};
  }
}
function save(s: Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

export const offlineInfo = (id: string) => load()[id];

/** Sizes the original-page images are requested at, so downloaded copies are reused. */
export const PAGE_WIDTHS = [800, 1200, 1600, 2400];
export const pageWidthFor = (px: number) => PAGE_WIDTHS.find((w) => w >= px) || 2400;

export async function downloadBook(
  bookId: string,
  includePages: boolean,
  onProgress: (done: number, total: number) => void,
): Promise<{ failed: number }> {
  const reg = await navigator.serviceWorker.ready;
  const sw = reg.active;
  if (!sw) throw new Error("Offline support is still starting — try again in a moment");
  const get = (u: string) => fetch(u).then((r) => r.json());
  const book: BookDetail = await get(`/api/books/${bookId}`);
  const urls = new Set<string>([
    `/api/books`,
    `/api/books/${bookId}`,
    `/api/books/${bookId}/cover`,
    `/api/books/${bookId}/figures`,
    `/api/books/${bookId}/knowledge`,
    `/api/books/${bookId}/overview`,
    `/api/books/${bookId}/highlights`,
    `/api/books/${bookId}/recap`,
    `/api/vocab`,
    `/api/vocab/due`,
  ]);
  for (const c of book.chapters) {
    urls.add(`/api/books/${bookId}/chapters/${c.idx}`);
    urls.add(`/api/books/${bookId}/chapters/${c.idx}/summary`);
    const chapter: { blocks: Block[] } = await get(`/api/books/${bookId}/chapters/${c.idx}`);
    for (const b of chapter.blocks) {
      if (b.kind === "fig" && b.figure_id !== null) urls.add(`/api/books/${bookId}/figures/${b.figure_id}`);
      if (b.kind === "page") urls.add(pageUrl(bookId, b.page, 1000));
    }
  }
  if (includePages && book.has_pages !== false) for (let p = 1; p <= book.page_count; p++) urls.add(pageUrl(bookId, p, 1200));
  const list = [...urls];
  return new Promise((resolve) => {
    const on = (e: MessageEvent) => {
      const m = e.data || {};
      if (m.type !== "progress" || m.id !== bookId) return;
      onProgress(m.done, m.total);
      if (m.done >= m.total) {
        navigator.serviceWorker.removeEventListener("message", on);
        const s = load();
        s[bookId] = { at: new Date().toISOString(), pages: includePages };
        save(s);
        resolve({ failed: m.failed });
      }
    };
    navigator.serviceWorker.addEventListener("message", on);
    sw.postMessage({ type: "download", id: bookId, urls: list });
  });
}

export function forgetOffline(bookId: string) {
  const s = load();
  delete s[bookId];
  save(s);
}

export function useOnline() {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(navigator.onLine);
    addEventListener("online", on);
    addEventListener("offline", on);
    return () => {
      removeEventListener("online", on);
      removeEventListener("offline", on);
    };
  }, []);
  return online;
}
