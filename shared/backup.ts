export const uploadSlots = 3;
export const block = 8 * 1024 * 1024;
export const maxFile = 15_000_000_000;
export const maxThumb = 128 * 1024;
export const formats = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};
export type Format = keyof typeof formats;
export type Manifest = {
  title: string;
  captured?: string;
  type: Format;
  bytes: number;
  hashes: string[];
};
export type Receipt = {
  id: string;
  next: number;
  complete: boolean;
  captureAdded?: true;
};
export async function hash(data: ArrayBuffer) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
}
export async function fingerprint(
  file: Blob,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  const hashes: string[] = [];
  for (let start = 0; start < file.size; start += block) {
    signal.throwIfAborted();
    const chunk = await file.slice(start, start + block).arrayBuffer();
    hashes.push(await hash(chunk));
    progress(start + chunk.byteLength);
  }
  signal.throwIfAborted();
  return hashes;
}
