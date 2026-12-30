import {
  block,
  type Format,
  fingerprint,
  formats,
  maxFile,
  maxThumb,
  type Receipt,
} from "../shared/backup";

async function thumbnail(file: File): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 300;
  canvas.height = 200;
  const ctx = canvas.getContext("2d");
  const empty = new Blob();
  if (!ctx) return empty;
  const url = URL.createObjectURL(file);
  const media = file.type.startsWith("video/")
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

type Candidate = {
  file: File;
  box: HTMLInputElement;
  state: HTMLElement;
  done: boolean;
  hashes?: string[];
};
function size(n: number) {
  return n < 1e6 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`;
}
export function backup(
  find: <T extends HTMLElement>(selector: string) => T,
  member: () => string,
  refresh: () => Promise<void>,
) {
  const panel = find("#backup");
  const pick = find<HTMLButtonElement>("#pick");
  const input = find<HTMLInputElement>("#files");
  const list = find("#candidates");
  const summary = find("#total");
  const run = find<HTMLButtonElement>("#begin");
  const cancel = find<HTMLButtonElement>("#dismiss");
  const progress = find<HTMLProgressElement>("#progress");
  let candidates: Candidate[] = [];
  let controller: AbortController | undefined;
  let generation = 0;
  function reset() {
    generation++;
    controller?.abort();
    controller = undefined;
    input.value = "";
    candidates = [];
    list.replaceChildren();
    panel.hidden = true;
    find("#library").hidden = false;
    summary.textContent = "";
    progress.hidden = true;
    run.textContent = "バックアップ開始";
    cancel.textContent = "取り消す";
    cancel.disabled = false;
    pick.disabled = false;
    find("#select").hidden = false;
  }
  function count() {
    const chosen = candidates.filter((c) => c.box.checked && !c.done);
    summary.textContent = `${chosen.length}件 ・ ${size(chosen.reduce((n, c) => n + c.file.size, 0))}`;
    run.disabled = !chosen.length;
  }
  pick.onclick = () => input.click();
  input.onchange = () => {
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    reset();
    panel.hidden = false;
    find("#library").hidden = true;
    pick.disabled = true;
    find("#select").hidden = true;
    candidates = files.map((file) => {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = true;
      box.onchange = count;
      const state = document.createElement("span");
      state.textContent = size(file.size);
      label.append(box, file.name, state);
      list.append(label);
      return { file, box, state, done: false };
    });
    count();
  };
  cancel.onclick = () => {
    void refresh();
  };
  run.onclick = async () => {
    if (controller) {
      controller.abort();
      return;
    }
    const current = generation;
    controller = new AbortController();
    const { signal } = controller;
    const who = member();
    const send = async (
      path: string,
      body: BodyInit,
      method = "PUT",
    ): Promise<Receipt> => {
      signal.throwIfAborted();
      const result = await fetch(path, {
        method,
        body,
        headers: { "X-Photo-Member": who },
        redirect: "error",
        signal,
      });
      if (!result.ok) throw Error(String(result.status));
      return result.json();
    };
    const chosen = candidates.filter((c) => c.box.checked && !c.done);
    for (const c of candidates) c.box.disabled = true;
    run.textContent = "一時停止";
    cancel.disabled = true;
    progress.hidden = false;
    progress.max = chosen.reduce((n, c) => n + c.file.size, 0) || 1;
    progress.value = 0;
    let sent = 0;
    for (const [index, c] of chosen.entries()) {
      const { file, state } = c;
      const type = file.type as Format;
      if (!Object.hasOwn(formats, type) || !file.size || file.size > maxFile) {
        state.textContent = "対象外";
        c.box.checked = false;
        continue;
      }
      try {
        const describe = (text: string) => {
          summary.textContent = `${index + 1}/${chosen.length}件 ・ ${text}`;
        };
        state.textContent = "照合中";
        c.hashes ??= await fingerprint(file, signal, (n) => {
          if (current === generation)
            describe(`照合 ${Math.floor((n * 100) / file.size)}%`);
        });
        const start = await send(
          "/api/uploads",
          JSON.stringify({
            title: file.name,
            type,
            bytes: file.size,
            hashes: c.hashes,
          }),
          "POST",
        );
        signal.throwIfAborted();
        if (!start.complete) {
          const base = `/api/uploads/${start.id}/`;
          for (let i = start.next; i < c.hashes.length; i++) {
            const offset = i * block;
            state.textContent = `${i + 1}/${c.hashes.length}`;
            describe(`${size(offset)} / ${size(file.size)}`);
            progress.value = sent + offset;
            await send(base + i, file.slice(offset, offset + block));
            signal.throwIfAborted();
          }
          describe("保存を確認中");
          await send(`${base}finish`, await thumbnail(file));
          signal.throwIfAborted();
        }
        c.done = true;
        c.box.checked = false;
        state.textContent = start.complete ? "保存済み" : "完了";
        sent += file.size;
        progress.value = sent;
      } catch (error) {
        if (current !== generation) return;
        state.textContent = signal.aborted
          ? "一時停止"
          : error instanceof Error && error.message === "507"
            ? "容量不足"
            : "未完了";
        break;
      }
    }
    if (current !== generation) return;
    controller = undefined;
    cancel.disabled = false;
    cancel.textContent = "一覧へ";
    for (const c of candidates) c.box.disabled = c.done;
    count();
    if (run.disabled) {
      summary.textContent = `完了・保存済み ${candidates.filter((c) => c.done).length}件`;
      run.textContent = "バックアップ開始";
    } else {
      summary.textContent = "未完了の項目は再開できます";
      run.textContent = "再開";
    }
  };
  return reset;
}
