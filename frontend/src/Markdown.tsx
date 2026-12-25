import { Fragment, type ReactNode } from "react";

/** Tiny, safe Markdown renderer for AI answers: paragraphs, bullets, numbered lists, headings, **bold**, *italic*. */
type Cite = ((n: number) => ReactNode) | undefined;
let cite: Cite;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = cite ? /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|_[^_\s][^_]*_|\[\d+\])/g : /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (cite && /^\[\d+\]$/.test(t)) out.push(<Fragment key={i++}>{cite(+t.slice(1, -1))}</Fragment>);
    else if (t.startsWith("**")) out.push(<strong key={i++}>{t.slice(2, -2)}</strong>);
    else out.push(<em key={i++}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** `onCite` turns [3]-style citations into clickable elements. */
export default function Markdown({ text, onCite }: { text: string; onCite?: (n: number) => ReactNode }) {
  cite = onCite;
  const lines = text.replace(/\r/g, "").split("\n");
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join(" "))}</p>);
    para = [];
  };
  const flushList = () => {
    if (list) {
      const items = list.items.map((it, i) => <li key={i}>{inline(it)}</li>);
      blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    }
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    const bullet = line.match(/^[-*•]\s+(.*)/);
    const num = line.match(/^\d+[.)]\s+(.*)/);
    const head = line.match(/^#{1,4}\s+(.*)/);
    if (!line) {
      flushPara();
      flushList();
    } else if (bullet || num) {
      flushPara();
      const ordered = !!num;
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      list.items.push((bullet || num)![1]);
    } else if (head) {
      flushPara();
      flushList();
      blocks.push(<h4 key={blocks.length}>{inline(head[1])}</h4>);
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return <Fragment>{blocks}</Fragment>;
}
