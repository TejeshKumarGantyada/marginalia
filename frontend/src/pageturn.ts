/**
 * Page-turn animation for the paged reader.
 *
 * The chapter is one long row of CSS columns that the reader slides with translateX. To animate a turn we
 * snapshot pages by cloning that row into overlay layers (shifted to the page we want), then rotate a "leaf"
 * in 3-D around the spine while the real content has already moved to the new page underneath.
 *
 *  one page  – forward: the old page swings away to the left; back: the previous page swings in over it.
 *  two pages – the right (or left) page flips over the spine; its back shows the next spread's page.
 */
export type TurnFx = "curl" | "slide" | "none";

type Opts = {
  viewport: HTMLElement;
  content: HTMLElement;
  from: number;
  to: number;
  spread: boolean;
  duration?: number;
};

let active: { finish: () => void } | null = null;

/** Finish any running turn at once (e.g. the reader taps faster than the animation). */
export function finishTurn() {
  active?.finish();
}

export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function snapshot(o: Opts, page: number, clip: "left" | "right" | null, cls: string) {
  const w = o.viewport.clientWidth;
  const layer = document.createElement("div");
  layer.className = "turn-face " + cls;
  const copy = o.content.cloneNode(true) as HTMLElement;
  copy.style.transition = "none";
  copy.style.transform = `translateX(${-page * w}px)`;
  copy.setAttribute("aria-hidden", "true");
  copy.querySelectorAll("[data-seq]").forEach((n) => n.removeAttribute("data-seq")); // keep lookups on the real text
  layer.appendChild(copy);
  if (clip) layer.style.clipPath = clip === "left" ? "inset(0 50% 0 0)" : "inset(0 0 0 50%)";
  const shade = document.createElement("div");
  shade.className = "turn-shade";
  if (clip) shade.style.clipPath = layer.style.clipPath;
  layer.appendChild(shade);
  return layer;
}

/**
 * Run the animation. Call this right *before* moving the real content to `to` (instantly).
 * Returns a promise that resolves when the overlay is gone.
 */
export function animateTurn(o: Opts): Promise<void> {
  finishTurn();
  const forward = o.to > o.from;
  const ms = o.duration ?? (o.spread ? 720 : 560);
  const stage = document.createElement("div");
  stage.className = "turn-stage" + (o.spread ? " spread" : "");
  const anims: Animation[] = [];
  const ease = "cubic-bezier(0.32, 0.08, 0.24, 1)";

  if (o.spread) {
    // static half of the old spread that the leaf will cover as it lands
    stage.appendChild(snapshot(o, o.from, forward ? "left" : "right", "static"));
    const leaf = document.createElement("div");
    leaf.className = "turn-leaf hinge-center";
    // The leaf lies over the right half at 0° (showing its front) and over the left half at -180° (showing
    // its back). Forward: old right page flips over to reveal the new left page on its back.
    // Backward: it starts over the left half showing the old left page and lands showing the new right page.
    const front = snapshot(o, forward ? o.from : o.to, "right", "front");
    const back = snapshot(o, forward ? o.to : o.from, "left", "back");
    leaf.append(front, back);
    stage.appendChild(leaf);
    o.viewport.appendChild(stage);
    const a = forward ? ["rotateY(0deg)", "rotateY(-180deg)"] : ["rotateY(-180deg)", "rotateY(0deg)"];
    anims.push(leaf.animate([{ transform: a[0] }, { transform: a[1] }], { duration: ms, easing: ease, fill: "forwards" }));
    // Swap faces exactly when the leaf stands on edge (90°). Same easing as the leaf, so offset 0.5 = 90°.
    // (backface-visibility alone lets the hidden face shine through in some browsers.)
    const shownFirst = forward ? front : back;
    const shownLast = forward ? back : front;
    const step = (from: number, to: number) => [
      { opacity: from, offset: 0 },
      { opacity: from, offset: 0.5 },
      { opacity: to, offset: 0.5001 },
      { opacity: to, offset: 1 },
    ];
    anims.push(shownFirst.animate(step(1, 0), { duration: ms, easing: ease, fill: "forwards" }));
    anims.push(shownLast.animate(step(0, 1), { duration: ms, easing: ease, fill: "forwards" }));
    // shading: darkest when the leaf stands upright
    for (const f of [front, back]) {
      const s = f.querySelector<HTMLElement>(".turn-shade")!;
      anims.push(s.animate([{ opacity: 0 }, { opacity: 0.5 }, { opacity: 0 }], { duration: ms, easing: "ease-in-out", fill: "forwards" }));
    }
  } else {
    if (!forward) stage.appendChild(snapshot(o, o.from, null, "static")); // old page stays until covered
    const leaf = document.createElement("div");
    leaf.className = "turn-leaf hinge-left";
    const face = snapshot(o, forward ? o.from : o.to, null, "front");
    leaf.appendChild(face);
    stage.appendChild(leaf);
    o.viewport.appendChild(stage);
    const frames = forward
      ? [
          { transform: "rotateY(0deg) translateZ(0)", offset: 0 },
          { transform: "rotateY(-55deg) translateZ(0)", offset: 0.55 },
          { transform: "rotateY(-100deg) translateZ(0)", offset: 1 },
        ]
      : [
          { transform: "rotateY(-100deg)", offset: 0 },
          { transform: "rotateY(-45deg)", offset: 0.45 },
          { transform: "rotateY(0deg)", offset: 1 },
        ];
    anims.push(leaf.animate(frames, { duration: ms, easing: ease, fill: "forwards" }));
    const s = face.querySelector<HTMLElement>(".turn-shade")!;
    anims.push(
      s.animate(forward ? [{ opacity: 0 }, { opacity: 0.55 }] : [{ opacity: 0.55 }, { opacity: 0 }], {
        duration: ms,
        easing: "ease-in",
        fill: "forwards",
      }),
    );
    // soft shadow the leaf casts on the page underneath
    const cast = document.createElement("div");
    cast.className = "turn-cast";
    stage.insertBefore(cast, leaf);
    anims.push(
      cast.animate(forward ? [{ opacity: 0.6 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 0.6 }, { opacity: 0 }], {
        duration: ms,
        fill: "forwards",
      }),
    );
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      anims.forEach((a) => a.cancel());
      stage.remove();
      if (active?.finish === finish) active = null;
      resolve();
    };
    active = { finish };
    anims[0].finished.then(finish, finish);
    setTimeout(finish, ms + 400); // safety net (background tab, etc.)
  });
}
