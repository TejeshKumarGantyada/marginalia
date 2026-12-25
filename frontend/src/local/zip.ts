/** Minimal reader for the .marginalia files made by tools/make_book_file.py (plain zip, no zip64/encryption). */
export type ZipEntry = { name: string; bytes: () => Promise<Uint8Array<ArrayBuffer>> };

export async function readZip(file: Blob): Promise<Map<string, ZipEntry>> {
  const bad = () => new Error("the file is damaged or isn't a Marginalia book file");
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  let e = tail.byteLength - 22;
  while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw bad();
  const count = tail.getUint16(e + 10, true);
  const size = tail.getUint32(e + 12, true);
  const start = tail.getUint32(e + 16, true);
  if (start + size > file.size) throw bad();
  const dir = new DataView(await file.slice(start, start + size).arrayBuffer());
  const out = new Map<string, ZipEntry>();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.byteLength || dir.getUint32(p, true) !== 0x02014b50) throw bad();
    const method = dir.getUint16(p + 10, true);
    const packed = dir.getUint32(p + 20, true);
    const nameLen = dir.getUint16(p + 28, true);
    const skip = dir.getUint16(p + 30, true) + dir.getUint16(p + 32, true);
    const at = dir.getUint32(p + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(dir.buffer, p + 46, nameLen));
    p += 46 + nameLen + skip;
    out.set(name, {
      name,
      bytes: async () => {
        const h = new DataView(await file.slice(at, at + 30).arrayBuffer());
        if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) throw bad();
        const from = at + 30 + h.getUint16(26, true) + h.getUint16(28, true);
        const raw = file.slice(from, from + packed);
        if (raw.size !== packed) throw bad();
        if (method === 0) return new Uint8Array(await raw.arrayBuffer());
        if (method !== 8) throw bad();
        if (typeof DecompressionStream === "undefined") throw new Error("this browser is too old, please update it");
        return new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      },
    });
  }
  return out;
}
