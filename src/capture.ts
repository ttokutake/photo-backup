import { validCapture } from "../shared/capture";

// 同じフォルダ選択の中だけで、拡張子と大文字小文字を含む相対パスを照合する。
type FolderFile = { name: string; webkitRelativePath?: string };
// 同じ出力の分割番号だけを無視する。親ディレクトリ、出力日時、グループ、アルバムは区別する。
function logicalPath(file: FolderFile) {
  return file.webkitRelativePath?.replace(
    /(^|\/)(takeout-\d{8}T\d{6}Z(?:-\d+)?-)(?!000)\d{3}(?=\/Takeout\/Google (?:フォト|Photos)\/[^/]+\/)/,
    "$1$2\0",
  );
}

export function sidecars<T extends FolderFile>(files: Iterable<T>) {
  const paths = new Map<string, T | null>();
  for (const f of files) {
    const p = logicalPath(f);
    if (p) paths.set(p, paths.has(p) ? null : f);
  }
  return (file: T) => {
    const path = logicalPath(file);
    if (!path || paths.get(path) !== file) return;
    const matches = [
      `${path}.json`,
      `${path}.supplemental-metadata.json`,
    ].filter((k) => paths.has(k));
    return matches.length === 1
      ? (paths.get(matches[0]) ?? undefined)
      : undefined;
  };
}

function ascii(v: DataView, p: number, len: number) {
  if (p + len > v.byteLength) throw RangeError();
  return String.fromCharCode(
    ...new Uint8Array(v.buffer, v.byteOffset + p, len),
  );
}
function exif(v: DataView) {
  const le = ascii(v, 0, 2) === "II";
  if (!le && ascii(v, 0, 2) !== "MM") return;
  const word = (p: number) => v.getUint16(p, le);
  const long = (p: number) => v.getUint32(p, le);
  if (word(2) !== 42) return;
  function tag(offset: number, key: number) {
    const n = word(offset);
    let match = 0;
    for (let i = 0; i < n; i++) {
      const p = offset + 2 + i * 12;
      if (word(p) !== key) continue;
      if (match) throw Error();
      match = p;
    }
    return match;
  }
  const pointer = tag(long(4), 0x8769);
  if (!pointer || word(pointer + 2) !== 4 || long(pointer + 4) !== 1) return;
  const dir = long(pointer + 8);
  function field(key: number) {
    const p = tag(dir, key);
    if (!p || word(p + 2) !== 2) return;
    const n = long(p + 4);
    if (n < 5 || n > 20) return;
    const raw = ascii(v, long(p + 8), n);
    if (raw.endsWith("\0")) return raw.slice(0, -1).trimEnd();
  }
  const value = field(0x9003);
  if (!value) return;
  const date = value.slice(0, 10).replaceAll(":", "-");
  if (value.length === 10) return date;
  if (value[10] === " ")
    return `${date}T${value.slice(11)}${field(0x9011) ?? ""}`;
}

// JPEG の APP1、PNG の eXIf、WebP の EXIF 以外は解析しない。
function photo(v: DataView) {
  const jpeg = v.getUint16(0) === 0xffd8;
  const png = ascii(v, 0, 4) === "\x89PNG";
  const webp = ascii(v, 0, 4) === "RIFF" && ascii(v, 8, 4) === "WEBP";
  if (!jpeg && !png && !webp) return;
  let p = jpeg ? 2 : png ? 8 : 12;
  let found: string | undefined;
  while (p + 8 <= v.byteLength) {
    let start: number, end: number;
    if (jpeg) {
      const marker = v.getUint16(p);
      if (marker < 0xff00 || marker === 0xffda || marker === 0xffd9) break;
      start = p + 4;
      end = p + 2 + v.getUint16(p + 2);
      if (end < start) return;
      p = end;
      if (marker !== 0xffe1 || ascii(v, start, 6) !== "Exif\0\0") continue;
    } else {
      const name = ascii(v, p + (png ? 4 : 0), 4);
      start = p + 8;
      end = start + v.getUint32(p + (png ? 0 : 4), webp);
      p = end + (png ? 4 : end % 2);
      if (name !== (png ? "eXIf" : "EXIF")) continue;
    }
    if (!png && ascii(v, start, 6) === "Exif\0\0") start += 6;
    const value = exif(new DataView(v.buffer, start, end - start));
    if (value && found && value !== found) return;
    if (value) found = value;
  }
  return found;
}

function boxes(v: DataView, start: number, end: number) {
  const children = [];
  for (let p = start; p + 8 <= end; ) {
    const n = v.getUint32(p);
    if (n < 8 || p + n > end || children.length >= 512) throw RangeError();
    children.push({ name: ascii(v, p + 4, 4), start: p + 8, end: p + n });
    p += n;
  }
  return children;
}
// HEIF は主画像への cdsc 参照が明示され、単一の連続領域に収まる Exif のみ。
async function heif(file: File, v: DataView) {
  const children = boxes(v, 4, v.byteLength);
  const one = (name: string) => {
    const items = children.filter((b) => b.name === name);
    if (items.length !== 1) throw Error();
    const b = items[0];
    return new DataView(v.buffer, b.start, b.end - b.start);
  };
  const primary = one("pitm"),
    ref = one("iref"),
    info = one("iinf"),
    loc = one("iloc");
  if (
    primary.getUint8(0) ||
    ref.getUint8(0) ||
    info.getUint8(0) ||
    loc.getUint8(0) > 1
  )
    return;
  const entries = boxes(info, 6, info.byteLength).filter(
    (b) =>
      b.name === "infe" &&
      b.end - b.start >= 12 &&
      info.getUint8(b.start) === 2 &&
      ascii(info, b.start + 8, 4) === "Exif",
  );
  if (entries.length !== 1) return;
  const id = info.getUint16(entries[0].start + 4);
  const refs = boxes(ref, 4, ref.byteLength).filter(
    (b) => b.name === "cdsc" && ref.getUint16(b.start) === id,
  );
  if (
    refs.length !== 1 ||
    refs[0].end - refs[0].start !== 6 ||
    ref.getUint16(refs[0].start + 2) !== 1 ||
    ref.getUint16(refs[0].start + 4) !== primary.getUint16(4)
  )
    return;
  if (loc.getUint8(4) !== 0x44 || ![0, 0x40].includes(loc.getUint8(5))) return;
  let p = 8;
  let metadata: Blob | undefined;
  for (let i = 0; i < loc.getUint16(6); i++) {
    const key = loc.getUint16(p);
    p += 2;
    const method = loc.getUint8(0) === 1 ? loc.getUint16(p) : 0;
    if (loc.getUint8(0) === 1) p += 2;
    const external = loc.getUint16(p);
    p += 2;
    const base = loc.getUint8(5) ? loc.getUint32(p) : 0;
    if (loc.getUint8(5)) p += 4;
    const count = loc.getUint16(p);
    p += 2;
    if (key === id) {
      if (metadata || external || method || count !== 1) return;
      const offset = base + loc.getUint32(p);
      const length = loc.getUint32(p + 4);
      if (length > 256 * 1024 || offset + length > file.size) return;
      metadata = file.slice(offset, offset + length);
    }
    p += 8 * count;
  }
  if (!metadata || p !== loc.byteLength) return;
  const bytes = await metadata.arrayBuffer();
  return exif(new DataView(bytes, 4 + new DataView(bytes).getUint32(0)));
}
// mdat（映像本体）を飛ばして moov 内の明示的な撮影日時だけを探す。
// mvhd は再エンコード時の作成日時になるため採用しない。
function movie(v: DataView) {
  const top = boxes(v, 0, v.byteLength);
  const dates = new Set<string>();
  const udta = top.find((b) => b.name === "udta");
  const tags = udta ? boxes(v, udta.start, udta.end) : [];
  for (const tag of tags) {
    if (tag.name !== "©day" || tag.start + 4 > tag.end) continue;
    const n = v.getUint16(tag.start);
    if (n <= 40 && tag.start + 4 + n === tag.end)
      dates.add(ascii(v, tag.start + 4, n));
  }
  for (const meta of [...top, ...tags].filter((b) => b.name === "meta")) {
    const parts = boxes(
      v,
      meta.start + (v.getUint32(meta.start) === 0 ? 4 : 0),
      meta.end,
    );
    const keys = parts.find((b) => b.name === "keys");
    const list = parts.find((b) => b.name === "ilst");
    if (!keys || !list) continue;
    const names = boxes(v, keys.start + 8, keys.end);
    for (const entry of boxes(v, list.start, list.end)) {
      const key = names[v.getUint32(entry.start - 4) - 1];
      if (
        key?.name !== "mdta" ||
        key.end - key.start !== 32 ||
        ascii(v, key.start, 32) !== "com.apple.quicktime.creationdate"
      )
        continue;
      for (const field of boxes(v, entry.start, entry.end)) {
        if (
          field.name === "data" &&
          v.getUint32(field.start) === 1 &&
          field.end - field.start <= 48
        )
          dates.add(ascii(v, field.start + 8, field.end - field.start - 8));
      }
    }
  }
  if (dates.size === 1)
    return [...dates][0].replace(/([+-]\d\d)(\d\d)$/, "$1:$2");
}

async function containerDate(file: File, isPhoto: boolean) {
  let p = 0;
  for (let i = 0; i < 64 && p + 8 <= file.size; i++) {
    const h = new DataView(await file.slice(p, p + 16).arrayBuffer());
    const n = h.getUint32(0);
    const size = n === 1 ? Number(h.getBigUint64(8)) : n || file.size - p;
    const start = p + (n === 1 ? 16 : 8);
    p += size;
    if (p < start || p > file.size) return;
    if (ascii(h, 4, 4) === (isPhoto ? "meta" : "moov")) {
      if (p - start > 2 * 1024 * 1024) return;
      const v = new DataView(await file.slice(start, p).arrayBuffer());
      return isPhoto ? heif(file, v) : movie(v);
    }
  }
}

export async function capture(file: File, type: string, sidecar?: File) {
  try {
    const isHeif = type === "image/heic" || type === "image/heif";
    const value =
      isHeif || type.startsWith("video/")
        ? await containerDate(file, isHeif)
        : photo(new DataView(await file.slice(0, 256 * 1024).arrayBuffer()));
    if (validCapture(value)) return value;
  } catch {
    /* 未対応・破損したメタデータで原本の保存を妨げない。 */
  }
  if (sidecar && sidecar.size <= 256 * 1024) {
    try {
      const meta = JSON.parse(await sidecar.text());
      const stamp = meta.photoTakenTime?.timestamp;
      if (
        meta.title !== file.name ||
        typeof stamp !== "string" ||
        !/^(-?[1-9]\d{0,11}|0)$/.test(stamp)
      )
        return;
      const value = new Date(Number(stamp) * 1000)
        .toISOString()
        .replace(".000Z", "Z");
      if (validCapture(value)) return value;
    } catch {
      /* 対応付けられない場合は撮影日不明。 */
    }
  }
}
