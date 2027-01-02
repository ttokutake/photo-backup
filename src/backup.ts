import {
  block,
  type Format,
  fingerprint,
  formats,
  maxThumb,
  type Receipt,
  uploadSlots,
} from "../shared/backup";
import { capture } from "./capture";
import { type Checkpoint, forget } from "./checkpoint";
import type { ZipSource } from "./takeout";

async function thumbnail(file: File, type: Format, signal: AbortSignal) {
  const first = await renderThumbnail(file, type, signal);
  if (first.size || !type.startsWith("video/")) return first;
  // 前のデコーダーを解放してから、動画だけ端末内で一度作り直す。
  await waitForRetry(300, signal);
  return renderThumbnail(file, type, signal);
}

async function renderThumbnail(file: File, type: Format, signal: AbortSignal) {
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  canvas.width = 300;
  canvas.height = 200;
  const ctx = canvas.getContext("2d");
  const empty = new Blob();
  if (!ctx) return empty;
  const media = type.startsWith("video/")
    ? document.createElement("video")
    : new Image();
  const url = URL.createObjectURL(file);
  const loaded = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  const fail = () => failed.reject();
  const timer = setTimeout(fail, 5000);
  signal.addEventListener("abort", fail, { once: true });
  try {
    const ready = () => loaded.resolve();
    if (media instanceof HTMLVideoElement) {
      media.muted = true;
      media.playsInline = true;
      media.preload = "auto";
      media.onloadeddata = ready;
    } else media.onload = ready;
    media.onerror = fail;
    media.src = url;
    await Promise.race([loaded.promise, failed.promise]);
    if (!(media instanceof HTMLVideoElement)) clearTimeout(timer);
    const [width, height] =
      media instanceof HTMLVideoElement
        ? [media.videoWidth, media.videoHeight]
        : [media.naturalWidth, media.naturalHeight];
    if (!width || !height) return empty;
    const scale = Math.max(300 / width, 200 / height);
    ctx.drawImage(
      media,
      (300 - width * scale) / 2,
      (200 - height * scale) / 2,
      width * scale,
      height * scale,
    );
    const blob = await Promise.race([
      new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.78),
      ),
      failed.promise,
    ]);
    return blob && blob.size <= maxThumb ? blob : empty;
  } catch {
    signal.throwIfAborted();
    return empty;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", fail);
    media.onerror = null;
    if (media instanceof HTMLVideoElement) media.onloadeddata = null;
    else media.onload = null;
    media.removeAttribute("src");
    if (media instanceof HTMLVideoElement) media.load();
    URL.revokeObjectURL(url);
  }
}

export function format(file: Pick<File, "name" | "type">): Format | undefined {
  if (Object.hasOwn(formats, file.type)) return file.type as Format;
  if (file.type && file.type !== "application/octet-stream") return;
  const ext = /[.]([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase();
  if (ext === "jpeg") return "image/jpeg";
  return (Object.keys(formats) as Format[]).find(
    (type) => formats[type] === ext,
  );
}

export type Candidate = {
  key: number;
  file: File | ZipSource;
  sidecar?: File;
  type: Format;
  checked: boolean;
  status?: string;
  done: boolean;
  captureAdded?: boolean;
  hashes?: string[];
  sent?: number;
};
export function size(n: number) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  return n < 1e6 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`;
}
class TransientFailure extends Error {
  constructor(readonly after: string | null = null) {
    super("一時的な通信エラー");
  }
}

const retrySeconds = [5, 15, 30];

function retryDelay(attempt: number, after: string | null) {
  const minimum = retrySeconds[attempt] * 1000;
  if (!after) return minimum;
  const requested = /^\d+$/.test(after)
    ? Number(after) * 1000
    : Date.parse(after) - Date.now();
  return Number.isNaN(requested) ? minimum : Math.max(minimum, requested);
}

function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function upload(
  file: File,
  type: Format,
  hashes: string[],
  captured: string | undefined,
  send: (path: string, body: BodyInit, method?: string) => Promise<Receipt>,
  signal: AbortSignal,
  describe: (text: string) => void,
  acknowledge: (bytes: number) => void,
  makePreview: () => Promise<Blob>,
) {
  const manifest = JSON.stringify({
    title: file.name,
    captured,
    type,
    bytes: file.size,
    hashes,
  });
  let id: string | undefined;
  let confirmed = 0;
  let pending: number | undefined;
  let preview: Blob | undefined;
  const confirmPart = (i: number) => {
    acknowledge(Math.min(block, file.size - i * block));
    confirmed = i + 1;
    pending = undefined;
  };
  for (let attempt = 0; ; attempt++) {
    try {
      // 成否不明の PUT を再送する前に、必ず所有者の受領記録を読み直す。
      describe(attempt ? "再試行 ・ 保存状況を確認中" : "保存済み分と照合中");
      const start = await send("/api/uploads", manifest, "POST");
      signal.throwIfAborted();
      if (
        typeof start.id !== "string" ||
        !/^[a-z0-9-]+$/.test(start.id) ||
        (id && id !== start.id) ||
        typeof start.complete !== "boolean" ||
        !Number.isInteger(start.next) ||
        start.next > hashes.length ||
        (!start.complete && start.next < confirmed)
      )
        throw Error("receipt");
      if (pending !== undefined && (start.complete || start.next > pending))
        confirmPart(pending);
      if (start.complete)
        return {
          duplicate: id === undefined,
          captureAdded: start.captureAdded,
        };
      id = start.id;
      confirmed = start.next;
      const base = `/api/uploads/${id}/`;
      for (let i = start.next; i < hashes.length; i++) {
        const offset = i * block;
        const part =
          hashes.length > 1 ? `（${i + 1}/${hashes.length}分割）` : "";
        describe(`送信中 ・ ${size(file.size)}${part}`);
        pending = i;
        const receipt = await send(
          base + i,
          file.slice(offset, offset + block),
        );
        signal.throwIfAborted();
        if (
          receipt.id !== id ||
          receipt.next !== i + 1 ||
          receipt.complete !== false
        )
          throw Error("part");
        confirmPart(i);
      }
      if (!preview) {
        describe("サムネイルを作成中");
        preview = await makePreview();
        signal.throwIfAborted();
      }
      describe("保存を確認中");
      const finished = await send(`${base}finish`, preview);
      signal.throwIfAborted();
      if (finished.id !== id || finished.complete !== true)
        throw Error("finish");
      return { duplicate: false };
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof TransientFailure) ||
        attempt >= retrySeconds.length
      )
        throw error;
      const delay = retryDelay(attempt, error.after);
      if (delay > 60000) throw error;
      describe(
        `${Math.ceil(delay / 1000)}秒後に再試行（${attempt + 1}/${retrySeconds.length}）`,
      );
      await waitForRetry(delay, signal);
    }
  }
}

export type Progress = {
  total: number;
  saved: number;
  duplicates: number;
  failed: number;
  processedBytes: number;
  bytes: number;
  sent: number;
  current: string;
  stage: string;
};

// 明示的に再開できるようキューをメモリに保持する。ハッシュ計算やパート受領のたびに
// 全ファイルをコピーせず、小さなスナップショットだけを通知する。
export async function runBackup(
  candidates: Candidate[],
  who: string,
  generation: string,
  controller: AbortController,
  beforeSend: (recovering: boolean) => Promise<AbortSignal>,
  report: (progress: Progress) => void,
  save: (record: Checkpoint) => Promise<void>,
) {
  const { signal } = controller;
  let recovered = false;
  function sender() {
    let recovery: "available" | "waiting" | "used" = "available";

    return async (
      path: string,
      body: BodyInit,
      method = "PUT",
    ): Promise<Receipt> => {
      const transport = await beforeSend(recovery === "waiting");
      signal.throwIfAborted();
      if (recovery === "waiting") {
        recovery = "used";
        recovered = true;
      }
      let result: Response | undefined;
      try {
        result = await fetch(path, {
          method,
          body,
          headers: { "X-Photo-Member": who, "X-Photo-Generation": generation },
          // ログインへのリダイレクトを一時的な通信障害と誤認しない。
          redirect: "manual",
          signal: transport,
        });
        if ([408, 429, 500, 502, 503, 504].includes(result.status))
          throw new TransientFailure(result.headers.get("Retry-After"));
        if (
          [401, 403].includes(result.status) ||
          result.type === "opaqueredirect"
        )
          forget();
        if (!result.ok) throw Error(String(result.status));
        return await result.json();
      } catch (error) {
        signal.throwIfAborted();
        // 非表示中の一時障害だけ、次の受領照合を前景復帰まで保留する。
        // 復帰後の再試行にも失敗したら、再び自動で送らない。
        const offline = transport.reason === "offline" && !result;
        if (
          !(error instanceof TransientFailure) &&
          !(error instanceof TypeError && !result) &&
          !offline
        )
          throw error;
        if (recovery === "used") throw Error("resume");
        if (document.hidden || offline) {
          if (recovered || recovery !== "available") throw Error("resume");
          recovery = "waiting";
        }
        throw error instanceof TransientFailure
          ? error
          : new TransientFailure();
      }
    };
  }
  const chosen = candidates.filter((c) => c.checked && !c.done);
  let processedBytes = 0,
    saved = 0,
    duplicates = 0,
    sent = 0,
    bytes = 0;
  for (const c of candidates) {
    if (!c.checked && !c.done) continue;
    if (c.done) {
      processedBytes += c.file.size;
      if (c.status === "保存済み") duplicates++;
      else saved++;
    }
    bytes += c.file.size;
    sent += c.sent ?? 0;
  }
  const initial = saved + duplicates;
  const total = chosen.length + initial;

  let current = "",
    stage = "";
  const update = (failed = 0) =>
    report({
      total,
      saved,
      duplicates,
      failed,
      processedBytes,
      bytes,
      sent,
      current,
      stage,
    });
  // 1 区間で収まる写真のみ並行して送る。大きい原本と動画は単独で送る。
  const small = (c: Candidate) =>
    c.type.startsWith("image/") && c.file.size <= block;

  // 写真の展開とハッシュ計算は並べず、転送だけを重ねる。
  let cpu = Promise.resolve();
  function serial<T>(work: () => Promise<T>) {
    const task = cpu.then(() => {
      signal.throwIfAborted();
      return work();
    });
    cpu = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  await save({ processed: initial, total });
  let stopped: Candidate | undefined;
  const active = new Set<string>();
  const deferred: number[] = [];
  const stages = new Map<number, string>();
  const label = (i: number) =>
    `${initial + i + 1}件目 ・ ${chosen[i].file.name}`;
  function refresh() {
    if (signal.aborted) return;
    // 先に始めた項目を優先し、複数の通知が交互に点滅するのを防ぐ。
    const focus = stages.entries().next().value;
    if (focus) {
      current = label(focus[0]);
      stage = focus[1];
    }
    update();
  }
  async function transfer(index: number) {
    const c = chosen[index];
    let key: string | undefined;
    const { type } = c;
    let release: (() => Promise<void>) | undefined;
    const describe = (text: string) => {
      stages.set(index, text);
      refresh();
    };
    try {
      c.status = "処理中";
      const { file, hashes, captured } = await serial(async () => {
        let file: File;
        let sidecar = c.sidecar;
        if ("open" in c.file) {
          describe("ZIP を確認中");
          try {
            ({ file, sidecar, release } = await c.file.open(signal));
          } catch {
            throw Error("zip");
          }
        } else file = c.file;
        signal.throwIfAborted();
        describe("内容を確認中");
        let lastPercent = 0;
        c.hashes ??= await fingerprint(file, signal, (n) => {
          const percent = Math.floor((n * 100) / file.size);
          if (percent !== lastPercent) describe(`内容を確認中 ${percent}%`);
          lastPercent = percent;
        });
        describe("撮影日を確認中");
        return {
          file,
          hashes: c.hashes,
          captured: await capture(file, type, sidecar),
        };
      });
      // 同じ内容の予約を競合させない。別の写真を先に送り、重複は後で照合する。
      if (active.has(hashes[0])) {
        deferred.push(index);
        delete c.status;
        return;
      }
      key = hashes[0];
      active.add(key);
      signal.throwIfAborted();
      const { duplicate, captureAdded } = await upload(
        file,
        type,
        hashes,
        captured,
        sender(),
        signal,
        describe,
        (acknowledged) => {
          c.sent = (c.sent ?? 0) + acknowledged;
          sent += acknowledged;
          refresh();
        },
        () => serial(() => thumbnail(file, type, signal)),
      );
      signal.throwIfAborted();
      c.done = true;
      c.captureAdded = captureAdded;
      c.checked = false;
      delete c.hashes;
      c.status = duplicate ? "保存済み" : "完了";
      processedBytes += file.size;
      if (duplicate) duplicates++;
      else saved++;
      stages.delete(index);
      refresh();
      if (saved + duplicates < total)
        await save({ processed: saved + duplicates, total });
    } catch (error) {
      if (stopped) {
        c.status = "一時停止";
        return;
      }
      stopped = c;
      current = label(index);
      c.status = signal.aborted
        ? "一時停止"
        : error instanceof Error && error.message === "507"
          ? "容量不足"
          : "未完了";
      stage =
        signal.reason === "connection"
          ? "接続変更で中断。再接続後に「再開」を押してください。"
          : signal.aborted
            ? "一時停止しました"
            : c.status === "容量不足"
              ? "容量不足で停止しました"
              : error instanceof Error && error.message === "zip"
                ? "ZIP を読み取れません。空き容量を確認するか、展開してフォルダから追加してください。"
                : error instanceof TransientFailure
                  ? "自動再試行を停止。時間をおいて再開してください。"
                  : "失敗しました。接続やファイルを確認してください。";
      update(signal.aborted ? 0 : 1);
      if (!signal.aborted) controller.abort("failed");
    } finally {
      await release?.().catch(() => {});
      if (key) active.delete(key);
      stages.delete(index);
    }
  }
  let next = 0;
  async function photos() {
    while (!stopped && next < chosen.length && small(chosen[next]))
      await transfer(next++);
  }
  while (!stopped && next < chosen.length) {
    if (!small(chosen[next])) await transfer(next++);
    else {
      await Promise.all(Array.from({ length: uploadSlots }, photos));
      for (const index of deferred) {
        if (stopped) break;
        await transfer(index);
      }
      deferred.length = 0;
    }
  }
  if (stopped) return stopped;
  current = "";
  stage = "処理完了 100%";
  update();
}
