import { hash } from "../shared/backup";

// 一つの端末で最後に開始した処理だけ。目録 ID・本人登録を平文で保存しない。
const key = "photo-backup:resume:1";
const limit = 16384;
export type Checkpoint = {
  captured?: string;
  name: string;
  bytes: number;
  confirmed: number;
  processed: number;
  total: number;
  digest: string;
  upcoming: string[];
};
export async function digest(hashes: string[]) {
  return hash(new TextEncoder().encode(hashes.join("")).buffer);
}
async function secret(session: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(session),
  );
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
export function forget() {
  try {
    localStorage.removeItem(key);
  } catch {}
}
export async function restore(session: string) {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
    if (!raw) return;
    if (raw.length > limit) throw Error();
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const text = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) },
      await secret(session),
      bytes.slice(12),
    );
    const { record, until } = JSON.parse(new TextDecoder().decode(text));
    if (until > Date.now()) return record as Checkpoint;
  } catch {}
  try {
    if (localStorage.getItem(key) === raw) forget();
  } catch {}
}
export function writer(session: string, signal: AbortSignal) {
  const material = secret(session).catch(() => undefined);
  return async (record: Checkpoint) => {
    try {
      const k = await material;
      if (!k || signal.aborted) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const payload = new TextEncoder().encode(
        JSON.stringify({ record, until: Date.now() + 7 * 86400000 }),
      );
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        k,
        payload,
      );
      if (signal.aborted) return;
      const value = btoa(
        String.fromCharCode(...iv, ...new Uint8Array(encrypted)),
      );
      if (value.length > limit) throw Error();
      localStorage.setItem(key, value);
    } catch {
      if (!signal.aborted) forget();
    }
  };
}
