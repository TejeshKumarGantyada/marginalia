import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  api,
  figureUrl,
  pageLabel,
  pageUrl,
  printedTotal,
  type Block,
  type BookDetail,
  type Highlight,
  type HlColor,
} from "./api";
import {
  ExplainCard,
  HighlightCard,
  Popover,
  SelectionBar,
  WordCard,
  type Anchor,
  type Lookup,
  type Mode,
} from "./Lookup";
import { AskPanel, ExplorePanel, RecapView, type ExploreTab } from "./Explore";
import { Contents, Drawer, PageView, SettingsPanel } from "./Panels";
import { englishVoices, rangeFor, setSpeakHighlight, speechSupported, splitSentences, useVoices } from "./speech";
import { useOnline } from "./offline";
import BookImg from "./BookImg";
import { LOCAL } from "./mode";
import { useSettings } from "./settings";
import { animateTurn, finishTurn, reducedMotion } from "./pageturn";

type Panel = null | "contents" | "explore" | "ask" | "settings" | "welcome";
type Pending = { seq?: number; end?: boolean; flash?: boolean } | null;
const WORD_CH = /[\p{L}\p{M}\p{N}'’\-]/u;
const TOPBAR = 56;
const BOTTOMBAR = 40;

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  if (d.caretRangeFromPoint) {
    const r = d.caretRangeFromPoint(x, y);
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  }
  return null;
}

function sentenceAround(text: string, start: number, end: number): string {
  const Seg = (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Seg) {
    const parts = [...new Seg("en", { granularity: "sentence" }).segment(text)];
    let i = parts.findIndex((p) => p.index <= start && start < p.index + p.segment.length);
    if (i < 0) return text;
    let s = parts[i].index;
    let e = parts[i].index + parts[i].segment.length;
    // very short "sentences" are usually abbreviations (c. 1450, St. Paul): widen
    while (e - s < 50 && (i > 0 || e < text.length)) {
      if (i > 0) s = parts[--i].index;
      else break;
    }
    const j = parts.findIndex((p) => p.index >= e);
    if (e - s < 50 && j >= 0) e = parts[j].index + parts[j].segment.length;
    return text.slice(s, Math.max(e, end)).trim();
  }
  const s = Math.max(text.lastIndexOf(". ", start) + 1, 0);
  const e2 = text.indexOf(". ", end);
  return text.slice(s, e2 < 0 ? text.length : e2 + 1).trim();
}

const rectOf = (r: DOMRect): Anchor => ({ top: r.top, left: r.left, bottom: r.bottom, right: r.right });

function setHighlight(range: Range | null) {
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const H = (window as unknown as { Highlight?: new (r: Range) => unknown }).Highlight;
  if (!reg || !H) return;
  if (range) reg.set("lookup", new H(range));
  else reg.delete("lookup");
}

/** Character offset of (node, offset) inside `root`'s text — highlights split paragraphs into several text nodes. */
function textOffset(root: Node, node: Node, offset: number) {
  let total = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) return total + offset;
    total += n.textContent?.length || 0;
  }
  return total;
}

/** Paragraph text with highlight marks (overlaps are clipped). */
function withHighlights(text: string, list?: Highlight[]) {
  if (!list?.length) return text;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const h of [...list].sort((a, b) => a.start - b.start)) {
    const s = Math.max(h.start, at);
    const e = Math.min(h.end, text.length);
    if (e <= s) continue;
    if (s > at) parts.push(text.slice(at, s));
    parts.push(
      <mark key={h.id} className={`hl hl-${h.color}${h.note ? " has-note" : ""}`} data-hl={h.id} title={h.note || undefined}>
        {text.slice(s, e)}
      </mark>,
    );
    at = e;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

function flashEl(el: HTMLElement) {
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 2200);
}

function useViewport() {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    let t = 0;
    const on = () => {
      clearTimeout(t);
      t = window.setTimeout(() => setSize({ w: window.innerWidth, h: window.innerHeight }), 120);
    };
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  return size;
}

export default function Reader({ bookId, jump }: { bookId: string; jump?: { chapter: number; seq: number } }) {
  const [book, setBook] = useState<BookDetail | null>(null);
  const [error, setError] = useState("");
  const [chapterIdx, setChapterIdx] = useState<number | null>(null);
  const [blocks, setBlocks] = useState<Block[] | null>(null);
  const [view, setView] = useState<"text" | "page">("text");
  const [page, setPage] = useState(1); // PDF page of the current reading position
  const [panel, setPanel] = useState<Panel>(null);
  const [exploreTab, setExploreTab] = useState<ExploreTab>("summary");
  const openExplore = (t: ExploreTab) => {
    setExploreTab(t);
    setPanel("explore");
  };
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [sel, setSel] = useState<{ text: string; paragraph: string; anchor: Anchor } | null>(null);
  const [hls, setHls] = useState<Highlight[]>([]);
  const [hlCard, setHlCard] = useState<{ hl: Highlight; anchor: Anchor; word?: Lookup; focus?: boolean } | null>(null);
  const reloadHls = useCallback(
    () =>
      api
        .highlights(bookId)
        .then((h) => {
          setHls(h);
          return h;
        })
        .catch(() => [] as Highlight[]),
    [bookId],
  );
  useEffect(() => {
    reloadHls();
  }, [reloadHls]);
  const [settings] = useSettings();
  const online = useOnline();
  const content = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pending = useRef<Pending>(null);
  const currentSeq = useRef(0);
  const [tick, setTick] = useState(0); // bump to re-measure the paged layout
  const [pageIdx, setPageIdx] = useState(0);
  const [pageTotal, setPageTotal] = useState(1);
  const lookupOpen = useRef(false);
  lookupOpen.current = !!lookup;

  // ---------------------------------------------------------------- layout geometry
  const vp = useViewport();
  const layout = settings.layout === "spread" && vp.w < 1000 ? "paged" : settings.layout;
  const paged = layout !== "scroll" && view === "text";
  const side =
    vp.w < 720 ? 22 : layout === "spread" ? Math.max(40, (vp.w - 1200) / 4) : Math.max(40, (vp.w - 700) / 2);
  // column gap = 2 * side, so one "screen" is exactly one viewport width (1 or 2 columns)
  const colW = layout === "spread" ? (vp.w - 4 * side) / 2 : vp.w - 2 * side;
  useEffect(() => {
    document.body.classList.toggle("no-scroll", paged);
    return () => document.body.classList.remove("no-scroll");
  }, [paged]);

  // ---------------------------------------------------------------- loading
  useEffect(() => {
    api
      .book(bookId)
      .then((b) => {
        setBook(b);
        document.title = `${b.title} · Marginalia`;
        const idx = jump
          ? Math.min(jump.chapter, Math.max(b.chapters.length - 1, 0))
          : Math.min(b.pos_chapter || 0, Math.max(b.chapters.length - 1, 0));
        pending.current = jump ? { seq: jump.seq, flash: true } : b.pos_seq ? { seq: b.pos_seq } : null;
        setPage(b.pos_page || 1);
        setChapterIdx(idx);
        // back after a break: offer a "Where was I?" recap
        const last = b.pos_updated_at ? new Date(b.pos_updated_at.replace(" ", "T") + "Z").getTime() : 0;
        if (!jump && b.pos_seq > 0 && last && Date.now() - last > 6 * 3600 * 1000) setPanel("welcome");
      })
      .catch((e) => setError(e.message));
  }, [bookId]);

  useEffect(() => {
    if (chapterIdx === null) return;
    let live = true;
    setBlocks(null);
    api
      .chapter(bookId, chapterIdx)
      .then((r) => live && setBlocks(r.blocks))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [bookId, chapterIdx]);

  useEffect(() => {
    document.fonts?.ready.then(() => setTick((t) => t + 1));
  }, []);

  // ---------------------------------------------------------------- position saving
  const saveTimer = useRef<number>(0);
  const savePos = useCallback(
    (el: HTMLElement | null | undefined) => {
      if (!el || chapterIdx === null) return;
      const seq = +el.dataset.seq!;
      const pg = +el.dataset.page!;
      currentSeq.current = seq;
      setPage(pg);
      clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => api.savePosition(bookId, chapterIdx, seq, pg).catch(() => {}), 1000);
    },
    [bookId, chapterIdx],
  );

  // ---------------------------------------------------------------- paged mode
  // pages are laid out as CSS columns and slid into view with a transform (no scroll clamping)
  const offsetPage = useRef(0);
  const pageOfX = (x: number) => Math.floor(x / Math.max(viewport.current?.clientWidth || 1, 1));
  const xOf = (r: DOMRect) => {
    // while a chapter fades in the page is slightly zoomed out: undo that, or a picture loading just then would
    // make us measure (and move to) an earlier page
    const v = viewport.current!;
    const box = v.getBoundingClientRect();
    const zoom = box.width / v.offsetWidth || 1;
    return (r.left - box.left) / zoom + offsetPage.current * v.clientWidth;
  };

  const blockAtPage = useCallback((k: number) => {
    const els = content.current?.querySelectorAll<HTMLElement>("[data-seq]") || [];
    for (const el of els) {
      const rects = el.getClientRects();
      if (!rects.length) continue;
      if (pageOfX(xOf(rects[rects.length - 1]) + 1) >= k) return el;
    }
    return els[els.length - 1];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When a page has no text block starting on it (chapter heading, inline contents list), remember
  // the page itself; otherwise a late image load would "restore" the reader to the next block's page.
  const anchorPage = useRef<number | null>(null);
  // When the page starts in the middle of a long block: how many pages into it we are, so that laying the
  // text out again (a picture loaded, the window was resized) doesn't go back to where the block starts.
  const pagesIntoBlock = useRef(0);
  // Where the last jump went. Pictures take no room until they load, so the text is laid out several times just
  // after a chapter opens: keep aiming for the same place until the reader turns a page.
  const jumpTarget = useRef<typeof pending.current>(null);

  const showPage = useCallback(
    (k: number, smooth: boolean) => {
      const v = viewport.current;
      const c = content.current;
      if (!v || !c) return;
      // measure before moving (during the slide animation positions are in flux)
      const el = blockAtPage(k);
      const first = el?.getClientRects()[0];
      const startsOn = first ? pageOfX(xOf(first) + 1) : k;
      anchorPage.current = startsOn > k ? k : null;
      pagesIntoBlock.current = Math.max(0, k - startsOn);
      c.style.transition = smooth ? "transform 0.3s ease" : "none";
      c.style.transform = `translateX(${-k * v.clientWidth}px)`;
      offsetPage.current = k;
      setPageIdx(k);
      savePos(el);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [blockAtPage, savePos],
  );

  useLayoutEffect(() => {
    if (!paged || !blocks || !viewport.current || !content.current) return;
    const v = viewport.current;
    if (v.clientWidth < 50) {
      requestAnimationFrame(() => setTick((t) => t + 1)); // not laid out yet
      return;
    }
    const last = content.current.lastElementChild as HTMLElement | null;
    const rects = last?.getClientRects();
    const lastX = rects?.length ? xOf(rects[rects.length - 1]) + rects[rects.length - 1].width : v.clientWidth;
    const total = Math.max(1, Math.ceil((lastX - 1) / v.clientWidth));
    setPageTotal(total);
    const jumped = pending.current;
    if (jumped) jumpTarget.current = jumped;
    const p = jumpTarget.current;
    pending.current = null;
    let target = 0;
    if (p?.end) target = total - 1;
    else if (!p && anchorPage.current !== null) target = anchorPage.current;
    else {
      const seq = p?.seq ?? currentSeq.current;
      const el = content.current.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
      if (el) {
        const r = el.getClientRects();
        if (r.length) target = pageOfX(xOf(r[0]) + 1);
        if (r.length && !p) target = Math.min(target + pagesIntoBlock.current, pageOfX(xOf(r[r.length - 1]) + 1));
        if (jumped?.flash) flashEl(el);
      }
    }
    showPage(Math.min(Math.max(target, 0), total - 1), false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paged, blocks, tick, vp.w, vp.h, layout, settings.fontSize, settings.lineHeight, settings.font]);

  // a new chapter fades in (the page itself was positioned without animation)
  useEffect(() => {
    if (!blocks || reducedMotion()) return;
    finishTurn();
    const el = paged ? viewport.current : content.current;
    el?.animate(
      [
        { opacity: 0, transform: paged ? "scale(0.985)" : "translateY(10px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 340, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks]);

  // turn to page k of this chapter with the chosen animation (curl / slide / none)
  const turnTo = useCallback(
    (k: number) => {
      jumpTarget.current = null;
      const fx = reducedMotion() ? "none" : settings.pageTurn;
      const v = viewport.current;
      const c = content.current;
      if (fx === "curl" && v && c) {
        animateTurn({ viewport: v, content: c, from: pageIdx, to: k, spread: layout === "spread" });
        showPage(k, false);
      } else showPage(k, fx === "slide");
    },
    [settings.pageTurn, pageIdx, layout, showPage],
  );

  const nextPage = useCallback(() => {
    if (!book || chapterIdx === null) return;
    if (pageIdx < pageTotal - 1) turnTo(pageIdx + 1);
    else if (chapterIdx < book.chapters.length - 1) {
      pending.current = jumpTarget.current = null;
      currentSeq.current = -1;
      anchorPage.current = 0; // open the next chapter on its first page
      setChapterIdx(chapterIdx + 1);
    }
  }, [book, chapterIdx, pageIdx, pageTotal, turnTo]);

  const prevPage = useCallback(() => {
    if (chapterIdx === null) return;
    if (pageIdx > 0) turnTo(pageIdx - 1);
    else if (chapterIdx > 0) {
      pending.current = { end: true };
      setChapterIdx(chapterIdx - 1);
    }
  }, [chapterIdx, pageIdx, turnTo]);

  // ---------------------------------------------------------------- read aloud
  const [speaking, setSpeaking] = useState<"off" | "playing" | "paused">("off");
  const speech = useRef({ token: 0, el: null as HTMLElement | null, sent: 0, continueNext: false });
  const [, setSettingsForVoice] = useSettings();
  const voices = useVoices();

  const nextBlockEl = (el: HTMLElement) => {
    let n = el.nextElementSibling as HTMLElement | null;
    while (n && !n.matches("[data-seq]")) n = n.nextElementSibling as HTMLElement | null;
    return n;
  };

  const keepVisible = (range: Range) => {
    const r = range.getClientRects()[0];
    if (!r) return;
    if (paged && viewport.current) {
      const k = pageOfX(xOf(r) + 1);
      if (k !== offsetPage.current) {
        jumpTarget.current = null;
        showPage(k, true);
      }
    } else if (r.top < TOPBAR + 20 || r.bottom > window.innerHeight - BOTTOMBAR - 60) {
      window.scrollBy({ top: r.top - window.innerHeight * 0.3, behavior: "smooth" });
    }
  };

  const stopSpeaking = () => {
    speech.current.token++;
    speech.current.continueNext = false;
    if (speechSupported()) speechSynthesis.cancel();
    setSpeakHighlight(null);
    setSpeaking("off");
  };

  const speakFrom = (el: HTMLElement | null, sentIdx: number, token: number) => {
    if (token !== speech.current.token) return;
    if (!el) {
      // end of chapter: carry on in the next one
      if (book && chapterIdx !== null && chapterIdx < book.chapters.length - 1) {
        speech.current.continueNext = true;
        pending.current = jumpTarget.current = null;
        anchorPage.current = 0;
        currentSeq.current = -1;
        setChapterIdx(chapterIdx + 1);
      } else stopSpeaking();
      return;
    }
    const textEl = el.querySelector<HTMLElement>(".para, .heading");
    const sents = textEl ? splitSentences(textEl.textContent || "") : [];
    if (!textEl || sentIdx >= sents.length) return speakFrom(nextBlockEl(el), 0, token);
    const s = sents[sentIdx];
    speech.current.el = el;
    speech.current.sent = sentIdx;
    const range = rangeFor(textEl, s.start, s.end);
    if (range) {
      setSpeakHighlight(range);
      keepVisible(range);
    }
    const u = new SpeechSynthesisUtterance(s.text);
    u.rate = settings.rate || 1;
    u.lang = "en-IN";
    const v = englishVoices().find((x) => x.name === settings.voice);
    if (v) u.voice = v;
    u.onend = () => speakFrom(el, sentIdx + 1, token);
    u.onerror = (e) => {
      if (e.error !== "interrupted" && e.error !== "canceled") speakFrom(el, sentIdx + 1, token);
    };
    speechSynthesis.speak(u);
  };

  const startSpeaking = (fromEl?: HTMLElement | null, sentIdx = 0) => {
    if (!speechSupported() || !content.current) return;
    speechSynthesis.cancel();
    const token = ++speech.current.token;
    const el =
      fromEl ||
      (paged
        ? blockAtPage(offsetPage.current)
        : content.current.querySelector<HTMLElement>(`[data-seq="${currentSeq.current}"]`) ||
          content.current.querySelector<HTMLElement>("[data-seq]"));
    setSpeaking("playing");
    speakFrom(el || null, sentIdx, token);
  };

  const pauseSpeaking = () => {
    speech.current.token++; // stops callbacks; resume restarts the saved sentence
    speechSynthesis.cancel();
    setSpeaking("paused");
  };

  // continue reading aloud after moving to the next chapter
  useEffect(() => {
    if (!blocks || !speech.current.continueNext) return;
    speech.current.continueNext = false;
    const t = setTimeout(() => startSpeaking(content.current?.querySelector<HTMLElement>("[data-seq]")), 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks]);

  useEffect(
    () => () => {
      speech.current.token++;
      if (speechSupported()) speechSynthesis.cancel();
      setSpeakHighlight(null);
    },
    [],
  );

  // restart the current sentence when speed or voice changes
  useEffect(() => {
    if (speaking === "playing") startSpeaking(speech.current.el, speech.current.sent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.rate, settings.voice]);

  // keyboard page turning
  useEffect(() => {
    if (!paged) return;
    const key = (e: KeyboardEvent) => {
      if (panel || (e.target as HTMLElement).closest("input,select,textarea")) return;
      if (["ArrowRight", "PageDown", " "].includes(e.key)) {
        e.preventDefault();
        setLookup(null);
        nextPage();
      } else if (["ArrowLeft", "PageUp"].includes(e.key)) {
        e.preventDefault();
        setLookup(null);
        prevPage();
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [paged, panel, nextPage, prevPage]);

  // swipe page turning
  const touch = useRef<{ x: number; y: number; t: number } | null>(null);
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    touch.current = { x: t.clientX, y: t.clientY, t: Date.now() };
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const s = touch.current;
    touch.current = null;
    if (!s || !paged) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    const selected = getSelection()?.toString().trim();
    if (selected || Math.abs(dx) < 50 || Math.abs(dy) > 70 || Date.now() - s.t > 800) return;
    setLookup(null);
    if (dx < 0) nextPage();
    else prevPage();
  };

  // ---------------------------------------------------------------- scroll mode
  useEffect(() => {
    if (paged || !blocks || view !== "text") return;
    const p = pending.current;
    pending.current = null;
    requestAnimationFrame(() => {
      const seq = p?.seq ?? (p?.end ? undefined : currentSeq.current);
      const el =
        seq !== undefined && seq >= 0 ? content.current?.querySelector<HTMLElement>(`[data-seq="${seq}"]`) : null;
      if (el) {
        el.scrollIntoView({ block: p?.flash ? "center" : "start" });
        if (p?.flash) flashEl(el);
      } else window.scrollTo({ top: p?.end ? document.body.scrollHeight : 0 });
    });
  }, [paged, blocks, view, tick]);

  useEffect(() => {
    if (paged || view !== "text" || !blocks) return;
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        const x = (content.current?.getBoundingClientRect().left ?? 0) + 60;
        savePos(document.elementFromPoint(x, TOPBAR + 34)?.closest<HTMLElement>("[data-seq]"));
      });
      if (window.innerWidth > 720) setLookup((l) => (l ? null : l));
    };
    addEventListener("scroll", onScroll, { passive: true });
    return () => removeEventListener("scroll", onScroll);
  }, [paged, view, blocks, savePos]);

  // ---------------------------------------------------------------- navigation
  const goTo = useCallback(
    (chapter: number, seq: number | null, flash = false) => {
      setView("text");
      setPanel(null);
      setLookup(null);
      pending.current = seq === null ? null : { seq, flash };
      anchorPage.current = seq === null ? 0 : null;
      jumpTarget.current = null;
      if (seq === null) currentSeq.current = -1;
      if (chapter === chapterIdx) setTick((t) => t + 1);
      else setChapterIdx(chapter);
    },
    [chapterIdx],
  );

  const isEpub = book?.has_pages === false; // no scanned pages to show (most EPUBs)
  const openPage = (p: number) => {
    if (isEpub) return;
    setPage(p);
    setView("page");
    setLookup(null);
    setSel(null);
  };

  const backToText = async () => {
    const loc = await api.locate(bookId, page);
    goTo(loc.chapter, loc.seq, true);
  };

  // ---------------------------------------------------------------- word tap / edge tap
  const onContentClick = (e: React.MouseEvent) => {
    if (lookupOpen.current) return; // this click just closed a card
    const s = getSelection();
    if (s && !s.isCollapsed && s.toString().trim()) return;
    const target = e.target as HTMLElement;
    const edgeTurn = () => {
      if (!paged) return;
      const w = window.innerWidth;
      if (e.clientX < w * 0.18) prevPage();
      else if (e.clientX > w * 0.82) nextPage();
    };
    if (target.closest("button, a, img")) return;
    const para = target.closest<HTMLElement>(".para, .heading, figcaption");
    if (!para) return edgeTurn();
    const c = caretAt(e.clientX, e.clientY);
    if (!c || c.node.nodeType !== Node.TEXT_NODE || !para.contains(c.node)) return edgeTurn();
    const text = c.node.textContent || "";
    let a = c.offset;
    let b = c.offset;
    while (a > 0 && WORD_CH.test(text[a - 1])) a--;
    while (b < text.length && WORD_CH.test(text[b])) b++;
    while (a < b && /['’\-]/.test(text[a])) a++;
    while (b > a && /['’\-]/.test(text[b - 1])) b--;
    if (b - a < 1 || !/\p{L}/u.test(text.slice(a, b))) return edgeTurn();
    const range = document.createRange();
    range.setStart(c.node, a);
    range.setEnd(c.node, b);
    const r = range.getBoundingClientRect();
    if (e.clientX < r.left - 6 || e.clientX > r.right + 6 || e.clientY < r.top - 6 || e.clientY > r.bottom + 6)
      return edgeTurn();
    setSel(null);
    const paraText = para.textContent || "";
    const blk = para.closest<HTMLElement>("[data-seq]");
    const mark = target.closest<HTMLElement>("mark.hl");
    const prev = blk?.previousElementSibling?.querySelector?.(".para")?.textContent || "";
    const off = textOffset(para, c.node, a);
    const wordLookup: Lookup = {
      kind: "word",
      word: text.slice(a, b),
      sentence: sentenceAround(paraText, off, off + (b - a)),
      paragraph: paraText.length < 250 && prev ? prev + "\n\n" + paraText : paraText,
      anchor: rectOf(r),
      seq: blk ? +blk.dataset.seq! : undefined,
      page: blk ? +blk.dataset.page! : undefined,
      chapter: chapterIdx ?? undefined,
    };
    const hl = mark ? hls.find((h) => h.id === +mark.dataset.hl!) : undefined;
    if (hl) {
      setHlCard({ hl, anchor: rectOf(mark!.getBoundingClientRect()), word: wordLookup });
      return;
    }
    setHighlight(range);
    setLookup(wordLookup);
  };

  // ---------------------------------------------------------------- highlights
  const onHighlight = async (color: HlColor, withNote: boolean) => {
    const s = getSelection();
    if (!s || !s.rangeCount || !content.current) return;
    const range = s.getRangeAt(0);
    const offsetIn = (root: Node, node: Node, off: number) => {
      const r = document.createRange();
      r.setStart(root, 0);
      r.setEnd(node, off);
      return r.toString().length;
    };
    const paras = [...content.current.querySelectorAll<HTMLElement>(".para")].filter((p) => range.intersectsNode(p));
    const made: number[] = [];
    for (const p of paras) {
      const blk = p.closest<HTMLElement>("[data-seq]");
      if (!blk) continue;
      const full = p.textContent || "";
      const start = p.contains(range.startContainer) ? offsetIn(p, range.startContainer, range.startOffset) : 0;
      const end = p.contains(range.endContainer) ? offsetIn(p, range.endContainer, range.endOffset) : full.length;
      if (end - start < 1) continue;
      try {
        const r = await api.addHighlight(bookId, { seq: +blk.dataset.seq!, start, end, text: full.slice(start, end), color });
        made.push(r.id);
      } catch {
        /* ignore */
      }
    }
    const anchor = sel?.anchor || rectOf(range.getBoundingClientRect());
    s.removeAllRanges();
    setSel(null);
    const fresh = await reloadHls();
    if (withNote && made.length) {
      const hl = fresh.find((h) => h.id === made[0]);
      if (hl) setHlCard({ hl, anchor, focus: true });
    }
  };

  const changeHl = async (id: number, p: { color?: HlColor; note?: string }) => {
    await api.editHighlight(id, p).catch(() => {});
    const fresh = await reloadHls();
    setHlCard((c) => (c && c.hl.id === id ? { ...c, hl: fresh.find((h) => h.id === id) || c.hl, focus: false } : c));
  };

  // ---------------------------------------------------------------- selection
  useEffect(() => {
    if (view !== "text") return;
    let t = 0;
    const on = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        const s = getSelection();
        if (!s || s.isCollapsed || !s.rangeCount) return setSel(null);
        const range = s.getRangeAt(0);
        if (!content.current?.contains(range.commonAncestorContainer)) return setSel(null);
        const text = s.toString().replace(/\s+/g, " ").trim();
        if (text.length < 2) return setSel(null);
        const startEl =
          range.startContainer.nodeType === Node.TEXT_NODE
            ? range.startContainer.parentElement
            : (range.startContainer as HTMLElement);
        const paragraph = startEl?.closest(".para, .heading")?.textContent || text;
        setSel({ text, paragraph, anchor: rectOf(range.getBoundingClientRect()) });
      }, 300);
    };
    document.addEventListener("selectionchange", on);
    return () => {
      document.removeEventListener("selectionchange", on);
      clearTimeout(t);
    };
  }, [view]);

  const onSelAction = (a: Mode | "meaning") => {
    if (!sel) return;
    const s = getSelection();
    const range = s && s.rangeCount ? s.getRangeAt(0).cloneRange() : null;
    setHighlight(range);
    const anchor = sel.anchor;
    if (a === "meaning") {
      const idx = Math.max(0, sel.paragraph.indexOf(sel.text));
      setLookup({
        kind: "word",
        word: sel.text,
        sentence: sentenceAround(sel.paragraph, idx, idx + sel.text.length),
        paragraph: sel.paragraph,
        anchor,
      });
    } else setLookup({ kind: "text", mode: a, text: sel.text, paragraph: sel.paragraph, anchor });
    s?.removeAllRanges();
    setSel(null);
  };

  const closeLookup = useCallback(() => {
    // let the click that closed the card finish before page-turn taps work again
    setTimeout(() => setLookup(null), 0);
    setHighlight(null);
  }, []);

  // ---------------------------------------------------------------- render
  const chapter = book && chapterIdx !== null ? book.chapters[chapterIdx] : null;
  const isContentsChapter = !!chapter && /^(table of )?contents$/i.test(chapter.title.trim());
  const relayout = useCallback(() => setTick((t) => t + 1), []);

  const hlBySeq = useMemo(() => {
    const m = new Map<number, Highlight[]>();
    for (const h of hls) m.set(h.seq, [...(m.get(h.seq) || []), h]);
    return m;
  }, [hls]);

  const rendered = useMemo(() => {
    if (!blocks || !book) return null;
    let lastPage = -1;
    return blocks.map((b) => {
      const marker =
        b.page !== lastPage ? (
          <button
            className="page-marker"
            onClick={() => openPage(b.page)}
            title={book.has_pages === false ? `Page ${pageLabel(book, b.page)}` : `Show the original page ${pageLabel(book, b.page)}`}
          >
            p.{pageLabel(book, b.page)}
          </button>
        ) : null;
      lastPage = b.page;
      let body;
      if (b.kind === "h")
        body = b.level === 1 ? <h2 className="heading">{b.text}</h2> : <h3 className="heading">{b.text}</h3>;
      else if (b.kind === "fig")
        body = (
          <figure>
            <BookImg
              src={figureUrl(bookId, b.figure_id!)}
              alt={b.text || "Figure"}
              width={b.width ?? undefined}
              height={b.height ?? undefined}
              onLoad={relayout}
              onClick={() => openPage(b.page)}
            />
            {b.text && <figcaption>{b.text}</figcaption>}
          </figure>
        );
      else if (b.kind === "page")
        body = (
          <figure className="page-inline">
            <BookImg src={pageUrl(bookId, b.page, 1000)} alt={`Page ${b.page}`} onLoad={relayout} onClick={() => openPage(b.page)} />
          </figure>
        );
      else body = <p className="para">{withHighlights(b.text, hlBySeq.get(b.seq))}</p>;
      return (
        <div className="blk" key={b.seq} data-seq={b.seq} data-page={b.page}>
          {marker}
          {body}
        </div>
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks, bookId, book, hlBySeq]);

  if (error)
    return (
      <div className="center-msg">
        <p>{error}</p>
        <a className="btn" href="#/">
          Back to library
        </a>
      </div>
    );
  if (!book || chapterIdx === null) return <div className="center-msg muted">Opening…</div>;

  const total = book.chapters.length;
  const pct = Math.round((page / Math.max(book.page_count, 1)) * 100);
  const readerStyle = {
    "--fs": settings.fontSize + "px",
    "--lh": settings.lineHeight,
    "--font": settings.font === "serif" ? "var(--serif)" : "var(--sans)",
    "--side": side + "px",
    "--colw": colW + "px",
    "--page-h": vp.h - TOPBAR - BOTTOMBAR + "px",
  } as CSSProperties;

  const chapterBody = (
    <>
      <div className="chapter-head">
        <small>
          Chapter {chapterIdx + 1} of {total} · pages {pageLabel(book, chapter!.start_page)}–{pageLabel(book, chapter!.end_page)}
        </small>
      </div>
      {isContentsChapter && (
        <div className="contents-inline">
          <h2 className="heading">Contents</h2>
          <Contents book={book} current={book.pos_chapter} onPick={(i) => goTo(i, null)} inline />
          <p className="muted small">The original contents page:</p>
        </div>
      )}
      {rendered}
      <div className="chapter-nav">
        {chapterIdx > 0 && (
          <button className="btn" onClick={() => goTo(chapterIdx - 1, null)}>
            ‹ {book.chapters[chapterIdx - 1].title}
          </button>
        )}
        <button className="btn" onClick={() => openExplore("summary")}>
          Chapter summary
        </button>
        {chapterIdx < total - 1 && (
          <button className="btn primary" onClick={() => goTo(chapterIdx + 1, null)}>
            {book.chapters[chapterIdx + 1].title} ›
          </button>
        )}
      </div>
    </>
  );

  return (
    <div className={"reader " + (paged ? "is-paged layout-" + layout : "is-scroll")} style={readerStyle}>
      <header className="topbar">
        <a className="icon-btn" href="#/" title="Library" aria-label="Library">
          ‹
        </a>
        <button className="toc-btn" onClick={() => setPanel("contents")} title="Contents">
          <span className="toc-icon">☰</span>
          <span className="toc-label">Contents</span>
        </button>
        <button className="title-btn" onClick={() => setPanel("contents")} title="Contents">
          <span className="t-book">{book.title}</span>
          <span className="t-chap">{chapter?.title}</span>
        </button>
        <nav className="tools">
          {!isEpub && (
            <button
              className={view === "page" ? "on" : ""}
              onClick={() => (view === "text" ? openPage(page) : backToText())}
              title="Switch between clean text and the original page"
            >
              {view === "text" ? "Original" : "Text"}
            </button>
          )}
          <button onClick={() => openExplore(exploreTab)} title="Recap, summary, people, timeline, terms and figures">
            Explore
          </button>
          <button onClick={() => setPanel("ask")} title="Ask the book or search it">
            Ask
          </button>
          {speechSupported() && (
            <button
              className={speaking !== "off" ? "on" : ""}
              onClick={() => (speaking === "off" ? startSpeaking() : stopSpeaking())}
              title="Read aloud"
              aria-label="Read aloud"
            >
              {speaking === "off" ? "🔊" : "■"}
            </button>
          )}
          <button onClick={() => setPanel("settings")} title="Reading settings" aria-label="Settings">
            Aa
          </button>
        </nav>
        <div className="progress" style={{ width: pct + "%" }} />
      </header>

      {view === "page" ? (
        <PageView book={book} page={page} onPage={setPage} />
      ) : paged ? (
        <>
          <div className="paged-viewport" ref={viewport} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
            <main className="paged-content text-col" ref={content} onClick={onContentClick}>
              {!blocks ? <p className="muted center">Loading chapter…</p> : chapterBody}
            </main>
          </div>
          <button className="turn prev" onClick={prevPage} aria-label="Previous page" disabled={pageIdx === 0 && chapterIdx === 0}>
            ‹
          </button>
          <button
            className="turn next"
            onClick={nextPage}
            aria-label="Next page"
            disabled={pageIdx >= pageTotal - 1 && chapterIdx >= total - 1}
          >
            ›
          </button>
        </>
      ) : (
        <main className="text-col scroll-col" ref={content} onClick={onContentClick}>
          {!blocks ? <p className="muted center">Loading chapter…</p> : chapterBody}
        </main>
      )}

      {speaking !== "off" && (
        <div className="speakbar">
          <button
            className="btn primary"
            onClick={() => (speaking === "playing" ? pauseSpeaking() : startSpeaking(speech.current.el, speech.current.sent))}
          >
            {speaking === "playing" ? "❚❚ Pause" : "▶ Resume"}
          </button>
          <label>
            Speed
            <select value={settings.rate} onChange={(e) => setSettingsForVoice({ rate: +e.target.value })}>
              {[0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75].map((r) => (
                <option key={r} value={r}>
                  {r}×
                </option>
              ))}
            </select>
          </label>
          <label className="voice-pick">
            Voice
            <select value={settings.voice} onChange={(e) => setSettingsForVoice({ voice: e.target.value })}>
              <option value="">Automatic</option>
              {voices.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name} ({v.lang})
                </option>
              ))}
            </select>
          </label>
          <button className="icon-btn" onClick={stopSpeaking} aria-label="Stop reading aloud">
            ×
          </button>
        </div>
      )}

      {!online && !LOCAL && <div className="offline-note">Offline · reading your downloaded copy. Meanings, Ask and AI recaps need a connection.</div>}

      <footer className="statusbar">
        <span>
          p. {pageLabel(book, page)} of {printedTotal(book)}
        </span>
        {paged && (
          <span className="chap-pages">
            {chapter?.title.length && chapter.title.length > 34 ? chapter.title.slice(0, 32) + "…" : chapter?.title} ·{" "}
            {pageIdx + 1}/{pageTotal}
          </span>
        )}
        <span>{pct}%</span>
      </footer>

      {sel && !lookup && (
        <SelectionBar
          anchor={sel.anchor}
          words={sel.text.split(/\s+/).length}
          onAction={onSelAction}
          onHighlight={onHighlight}
        />
      )}

      {hlCard && !lookup && (
        <Popover anchor={hlCard.anchor} onClose={() => setTimeout(() => setHlCard(null), 0)}>
          <HighlightCard
            key={hlCard.hl.id}
            hl={hlCard.hl}
            autoFocus={hlCard.focus}
            word={hlCard.word?.kind === "word" ? hlCard.word.word : undefined}
            onChange={(p) => changeHl(hlCard.hl.id, p)}
            onDelete={async () => {
              await api.deleteHighlight(hlCard.hl.id).catch(() => {});
              setHlCard(null);
              reloadHls();
            }}
            onLookup={() => {
              const w = hlCard.word;
              setHlCard(null);
              if (w) setLookup(w);
            }}
          />
        </Popover>
      )}

      {lookup && (
        <Popover anchor={lookup.anchor} onClose={closeLookup}>
          {lookup.kind === "word" ? (
            <WordCard
              bookId={bookId}
              l={lookup}
              onExplain={(mode, text) => setLookup({ kind: "text", mode, text, paragraph: lookup.paragraph, anchor: lookup.anchor })}
            />
          ) : (
            <ExplainCard bookId={bookId} l={lookup} />
          )}
        </Popover>
      )}

      {panel === "contents" && (
        <Drawer title="Contents" side="left" onClose={() => setPanel(null)}>
          <Contents
            book={book}
            current={chapterIdx}
            onPick={(i) => goTo(i, null)}
            onMark={(i, read) => {
              setBook((b) => (b ? { ...b, read_marks: { ...b.read_marks, [String(i)]: read } } : b));
              api.markChapter(bookId, i, read).catch(() => {});
            }}
          />
        </Drawer>
      )}
      {panel === "explore" && (
        <Drawer title="Explore" wide onClose={() => setPanel(null)}>
          <ExplorePanel
            book={book}
            chapterIdx={chapterIdx}
            posSeq={currentSeq.current}
            tab={exploreTab}
            setTab={setExploreTab}
            onJump={(c, seq) => goTo(c, seq, seq !== null)}
            onHighlightsChanged={reloadHls}
          />
        </Drawer>
      )}
      {panel === "ask" && (
        <Drawer title="Ask the book" wide onClose={() => setPanel(null)}>
          <AskPanel book={book} posSeq={currentSeq.current} onJump={(c, seq) => goTo(c, seq, seq !== null)} />
        </Drawer>
      )}
      {panel === "welcome" && (
        <div className="scrim centered" onClick={() => setPanel(null)}>
          <div className="welcome" onClick={(e) => e.stopPropagation()}>
            <RecapView book={book} welcome onContinue={() => setPanel(null)} />
          </div>
        </div>
      )}
      {panel === "settings" && (
        <Drawer title="Reading settings" onClose={() => setPanel(null)}>
          <SettingsPanel />
        </Drawer>
      )}
    </div>
  );
}
