import {
  block,
  type Format,
  formats,
  hash,
  type Manifest,
  maxFile,
  maxThumb,
} from "../shared/backup";
import { validCapture } from "../shared/capture";
export const capacity = 100_000_000_000;
export function fits(used: number, bytes: number) {
  return (
    Number.isSafeInteger(used) &&
    used >= 0 &&
    Number.isSafeInteger(bytes) &&
    bytes > 0 &&
    bytes <= maxFile &&
    used + bytes + maxThumb <= capacity
  );
}
export function valid(value: Manifest) {
  return (
    value &&
    typeof value.title === "string" &&
    value.title.trim().length > 0 &&
    value.title.length <= 255 &&
    value.title.isWellFormed() &&
    !Array.from(value.title).some((c) => c.charCodeAt(0) < 32) &&
    !/[\\/]/.test(value.title) &&
    typeof value.type === "string" &&
    Object.hasOwn(formats, value.type) &&
    (value.captured === undefined || validCapture(value.captured)) &&
    fits(0, value.bytes) &&
    Array.isArray(value.hashes) &&
    value.hashes.length === Math.ceil(value.bytes / block) &&
    value.hashes.every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))
  );
}
export function contentId({
  bytes,
  hashes,
}: Pick<Manifest, "bytes" | "hashes">) {
  return hash(
    new TextEncoder().encode(JSON.stringify([1, bytes, hashes])).buffer,
  );
}

// 原本全体をデコードせずに、明らかな形式の不一致を拒否する。
export function matchesHeader(type: Format, bytes: ArrayBuffer) {
  const head = new Uint8Array(bytes, 0, Math.min(12, bytes.byteLength));
  if (type === "image/jpeg")
    return head[0] === 255 && head[1] === 216 && head[2] === 255;
  if (type === "image/png")
    return [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => head[i] === v);
  const text = String.fromCharCode(...head);
  if (type === "image/webp")
    return text.startsWith("RIFF") && text.endsWith("WEBP");
  const box = text.slice(4, 8);
  return (
    box === "ftyp" ||
    (type === "video/quicktime" && ["moov", "mdat", "wide"].includes(box))
  );
}
