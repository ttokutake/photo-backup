import {
  block,
  type Format,
  fingerprint,
  formats,
  maxThumb,
  type Receipt,
} from "../shared/backup";
import { capture } from "./capture";
import { type Checkpoint, digest, forget } from "./checkpoint";

async function thumbnail(file: File, type: Format): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 300;
  canvas.height = 200;
  const ctx = canvas.getContext("2d");
  const empty = new Blob();
  if (!ctx) return empty;
  const url = URL.createObjectURL(file);
  const media = type.startsWith("video/")
    ? document.createElement("video")
    : new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(reject, 5000);
      const ready = () => {
        clearTimeout(timer);
        resolve();
      };
      if (media instanceof HTMLVideoElement) {
        media.muted = true;
        media.playsInline = true;
        media.preload = "auto";
        media.onloadeddata = ready;
      } else media.onload = ready;
      media.onerror = () => {
        clearTimeout(timer);
        reject();
      };
      media.src = url;
    });
    const [width, height] =
      media instanceof HTMLVideoElement
        ? [media.videoWidth, media.videoHeight]
        : [media.naturalWidth, media.naturalHeight];
    const scale = Math.max(300 / width, 200 / height);
    ctx.drawImage(
      media,
      (300 - width * scale) / 2,
      (200 - height * scale) / 2,
      width * scale,
      height * scale,
    );
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.78),
    );
    return blob && blob.size <= maxThumb ? blob : empty;
  } catch {
    return empty;
  } finally {
    media.removeAttribute("src");
    if (media instanceof HTMLVideoElement) media.load();
    URL.revokeObjectURL(url);
  }
}

export function format(file: File): Format | undefined {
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
  file: File;
  sidecar?: File;
  restoredDate?: string;
  type: Format;
  checked: boolean;
  status?: string;
  done: boolean;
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
  remember: (confirmed: number) => Promise<void>,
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
      if (start.complete) return id === undefined;
      id = start.id;
      confirmed = start.next;
      await remember(Math.min(file.size, confirmed * block));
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
        await remember(Math.min(file.size, confirmed * block));
      }
      if (!preview) {
        describe("サムネイルを作成中");
        preview = await thumbnail(file, type);
      }
      describe("保存を確認中");
      const finished = await send(`${base}finish`, preview);
      signal.throwIfAborted();
      if (finished.id !== id || finished.complete !== true)
        throw Error("finish");
      return false;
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
  signal: AbortSignal,
  beforeSend: (recovering: boolean) => Promise<AbortSignal>,
  report: (progress: Progress) => void,
  save: (record: Checkpoint) => Promise<void>,
) {
  let recovery: "available" | "waiting" | "used" = "available";
  let resumedFile = false;
  const send = async (
    path: string,
    body: BodyInit,
    method = "PUT",
  ): Promise<Receipt> => {
    const transport = await beforeSend(recovery === "waiting");
    signal.throwIfAborted();
    if (recovery === "waiting") {
      recovery = "used";
      resumedFile = true;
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
      if (resumedFile) throw Error("resume");
      if (document.hidden || offline) {
        if (recovery !== "available") throw Error("resume");
        recovery = "waiting";
      }
      throw error instanceof TransientFailure ? error : new TransientFailure();
    }
  };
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
  const total = chosen.length + saved + duplicates;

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
  for (const [index, c] of chosen.entries()) {
    const { file, type } = c;
    try {
      current = `${saved + duplicates + 1}件目 ・ ${file.name}`;
      c.status = "処理中";
      const describe = (text: string) => {
        if (!signal.aborted) {
          stage = text;
          update();
        }
      };
      describe("内容を確認中");
      let lastPercent = 0;
      c.hashes ??= await fingerprint(file, signal, (n) => {
        const percent = Math.floor((n * 100) / file.size);
        if (lastPercent !== percent) describe(`内容を確認中 ${percent}%`);
        lastPercent = percent;
      });
      describe("撮影日を確認中");
      const captured = c.restoredDate ?? (await capture(file, type, c.sidecar));
      signal.throwIfAborted();
      const record = {
        captured,
        name: file.name.slice(0, 255),
        bytes: file.size,
        digest: await digest(c.hashes),
        processed: saved + duplicates,
        total,
        upcoming: chosen
          .slice(index + 1, index + 9)
          .map((n) => n.file.name.slice(0, 255)),
      };
      const duplicate = await upload(
        file,
        type,
        c.hashes,
        captured,
        send,
        signal,
        describe,
        (acknowledged) => {
          c.sent = (c.sent ?? 0) + acknowledged;
          sent += acknowledged;
          update();
        },
        (confirmed) => save({ ...record, confirmed }),
      );
      signal.throwIfAborted();
      resumedFile = false;
      c.done = true;
      c.checked = false;
      delete c.hashes;
      c.status = duplicate ? "保存済み" : "完了";
      processedBytes += file.size;
      if (duplicate) duplicates++;
      else saved++;

      update();
    } catch (error) {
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
              : error instanceof TransientFailure
                ? "自動再試行を停止。時間をおいて再開してください。"
                : "失敗しました。接続やファイルを確認してください。";
      update(signal.aborted ? 0 : 1);

      return c;
    }
  }
  current = "";
  stage = "処理完了 100%";
  update();
}
