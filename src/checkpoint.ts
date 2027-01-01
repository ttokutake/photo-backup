import { secret } from "./deviceKey";

// 一つの端末で最後に開始した処理だけ。目録 ID・本人登録を平文で保存しない。
const key = "photo-backup:resume:1";
const limit = 16384;
const day = 86_400_000;
export type Checkpoint = {
  processed: number;
  total: number;
};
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
    const { record, updatedAt, until } = JSON.parse(
      new TextDecoder().decode(text),
    );
    // 旧記録は更新から7日後の期限だけを持つ。読み出しでは期限を延ばさない。
    const saved = updatedAt ?? until - 7 * day;
    // 旧形式からも件数だけを読む。受領済み区間の判定はサーバーに任せる。
    const { processed, total } = record;
    if (
      Number.isSafeInteger(saved) &&
      saved + day > Date.now() &&
      Number.isSafeInteger(processed) &&
      Number.isSafeInteger(total) &&
      processed >= 0 &&
      processed < total
    )
      return { processed, total } as Checkpoint;
  } catch {}
  try {
    if (localStorage.getItem(key) === raw) forget();
  } catch {}
}
export function writer(session: string, signal: AbortSignal) {
  const material = secret(session).catch(() => undefined);
  let latest = 0;
  return async (record: Checkpoint) => {
    const revision = ++latest;
    try {
      const k = await material;
      if (!k || signal.aborted) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const payload = new TextEncoder().encode(
        JSON.stringify({ record, updatedAt: Date.now() }),
      );
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        k,
        payload,
      );
      if (signal.aborted || revision !== latest) return;
      const value = btoa(
        String.fromCharCode(...iv, ...new Uint8Array(encrypted)),
      );
      if (value.length > limit) throw Error();
      localStorage.setItem(key, value);
    } catch {
      if (!signal.aborted && revision === latest) forget();
    }
  };
}
