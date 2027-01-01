import { block, hash } from "../shared/backup";
import { photoLimit } from "../shared/media";
import { secret } from "./deviceKey";

export const lifetime = 24 * 60 * 60 * 1000;
export const countLimit = 10;
export type Cached = { tag: string; blob: Blob; until: number };
type Entry = Omit<Cached, "blob"> & {
  id: string;
  owner: string;
  used: number;
  size: number;
  type: string;
  iv: Uint8Array<ArrayBuffer>;
};
const encode = (s: string) => new TextEncoder().encode(s).buffer;

// 原本を読み出さずに件数・合計容量と期限を管理する。保存できない場合も閲覧を止めない。
async function transaction<T>(
  fn: (entries: IDBObjectStore, bodies: IDBObjectStore) => Promise<T>,
) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("photo-backup:viewer", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("entries", { keyPath: "id" });
      request.result.createObjectStore("bodies");
    };
    request.onerror = request.onblocked = () => reject(Error());
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const tx = db.transaction(["entries", "bodies"], "readwrite");
    try {
      return await fn(tx.objectStore("entries"), tx.objectStore("bodies"));
    } catch (error) {
      tx.abort();
      throw error;
    }
  } finally {
    db.close();
  }
}
function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error());
  });
}
let revision = 0;
export function prune(scope: string) {
  const current = ++revision;
  void (async () => {
    const owner = scope ? await hash(encode(scope)) : "";
    if (current !== revision) return;
    await transaction(async (entries, bodies) => {
      for (const row of await read<Entry[]>(entries.getAll())) {
        if (row.owner !== owner || row.until <= Date.now()) {
          entries.delete(row.id);
          bodies.delete(row.id);
        }
      }
    });
  })().catch(() => {});
}
// 保存する所有者識別子と暗号鍵は用途別に導出する。大きな原本の全体を一度に展開しない。
async function transform(
  scope: string,
  row: Entry,
  body: Blob | ArrayBuffer[],
) {
  const key = await secret(`viewer-v1:${scope}`);
  // WebKit の一時領域でも利用できるよう、IndexedDB には Blob を渡さない。
  const chunks: ArrayBuffer[] = [];
  const mode = Array.isArray(body) ? "decrypt" : "encrypt";
  const count = Array.isArray(body)
    ? body.length
    : Math.ceil(body.size / block);
  if (!count || count > Math.ceil(photoLimit / block)) throw Error();
  for (let i = 0; i < count; i++) {
    const iv = row.iv.slice();
    iv[11] ^= i;
    const additionalData = encode(
      JSON.stringify([row.id, row.tag, row.type, row.until, i, count]),
    );
    const input = Array.isArray(body)
      ? body[i]
      : await body.slice(i * block, (i + 1) * block).arrayBuffer();
    const bytes = await crypto.subtle[mode](
      { name: "AES-GCM", iv, additionalData },
      key,
      input,
    );
    chunks.push(bytes);
  }
  return chunks;
}
export async function lookup(
  scope: string,
  path: string,
): Promise<Cached | undefined> {
  try {
    const id = await hash(encode(scope + path));
    const pair = await Promise.race([
      new Promise<undefined>((resolve) => setTimeout(resolve, 1000)),
      transaction(async (entries, bodies) => {
        const row: Entry | undefined = await read(entries.get(id));
        if (!row || row.until <= Date.now()) return;
        const data = await read(bodies.get(id));
        if (!data) return;
        return { row, data };
      }),
    ]);
    if (!pair) return;
    const { row, data } = pair;
    if (row.id !== id || row.owner !== (await hash(encode(scope)))) return;
    return {
      tag: row.tag,
      until: row.until,
      blob: new Blob(await transform(scope, row, data), { type: row.type }),
    };
  } catch {
    return;
  }
}
export async function save(
  scope: string,
  path: string,
  { blob, tag, until }: Cached,
  hit: boolean,
) {
  const current = revision;
  try {
    const id = await hash(encode(scope + path));
    const used = Date.now();
    if (hit) {
      await transaction(async (entries) => {
        const row: Entry | undefined = await read(entries.get(id));
        if (row?.tag === tag) entries.put({ ...row, used });
      });
      return;
    }
    const row: Entry = {
      id,
      owner: await hash(encode(scope)),
      used,
      tag,
      until,
      type: blob.type,
      size: blob.size,
      iv: crypto.getRandomValues(new Uint8Array(12)),
    };
    const data = await transform(scope, row, blob);
    if (current !== revision) return;
    await transaction(async (entries, bodies) => {
      const rows: Entry[] = await read(entries.getAll());
      if (current !== revision) return;
      let count = 1,
        bytes = row.size;
      for (const old of rows.sort((a, b) => b.used - a.used)) {
        if (old.id === id) continue;
        if (old.owner === row.owner && old.until > used) {
          count++;
          bytes += old.size;
          if (count <= countLimit && bytes <= photoLimit) continue;
        }
        entries.delete(old.id);
        bodies.delete(old.id);
      }
      entries.put(row);
      bodies.put(data, id);
    });
  } catch {}
}
