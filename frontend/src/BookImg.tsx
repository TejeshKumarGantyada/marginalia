import { useEffect, useState, type ImgHTMLAttributes } from "react";
import { imageUrl } from "./local/store";
import { LOCAL } from "./mode";

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string };

/** <img> for a cover / figure / page address from api.ts; on the server-less site it is read from browser storage. */
export default function BookImg(props: Props) {
  return LOCAL ? <StoredImg {...props} /> : <img {...props} />;
}

/** An <img> without a picture takes no room, so a blank one of the right shape holds the place until the real one
 *  is read; otherwise the pages would shift under the reader. */
const blank = (w: unknown, h: unknown) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w || 1}" height="${h || 1}"/>`)}`;

function StoredImg({ src, ...rest }: Props) {
  const [found, setFound] = useState<{ src: string; url: string | null }>();
  useEffect(() => {
    let live = true;
    const [, book, name] = src.match(/^stored:([\w-]+)\/([^?]+)/) || [];
    if (book) imageUrl(book, name).then((url) => live && setFound({ src, url })).catch(() => {});
    return () => {
      live = false;
    };
  }, [src]);
  return <img {...rest} src={(found?.src === src && found.url) || blank(rest.width, rest.height)} />;
}
