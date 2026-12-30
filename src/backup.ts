import {
  block,
  type Format,
  fingerprint,
  formats,
  maxFile,
  maxThumb,
  type Receipt,
} from "../shared/backup";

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

function format(file: File): Format | undefined {
  if (Object.hasOwn(formats, file.type)) return file.type as Format;
  if (file.type && file.type !== "application/octet-stream") return;
  const ext = /[.]([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase();
  if (ext === "jpeg") return "image/jpeg";
  return (Object.keys(formats) as Format[]).find(
    (type) => formats[type] === ext,
  );
}

type Candidate = {
  file: File;
  type: Format;
  checked: boolean;
  status?: string;
  done: boolean;
  hashes?: string[];
};
function size(n: number) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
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
  const folder = find<HTMLButtonElement>("#folder");
  const directory = find<HTMLInputElement>("#directory");
  folder.hidden = !("webkitdirectory" in directory);
  const all = find<HTMLInputElement>("#all");
  const clearFiles = find<HTMLButtonElement>("#clearFiles");
  const back = find<HTMLButtonElement>("#backPage");
  const next = find<HTMLButtonElement>("#nextPage");
  const excluded = find("#excluded");
  const pageSize = 50;
  let offset = 0;
  let skipped = 0;
  let candidates: Candidate[] = [];
  let controller: AbortController | undefined;
  let generation = 0;
  let choosing = "";
  let suspended = "";
  let emptyFolder = false;
  function clear(preservePicker = false) {
    generation++;
    controller?.abort();
    controller = undefined;
    list.replaceChildren();
    panel.hidden = true;
    find("#library").hidden = false;
    pick.disabled = folder.disabled = true;
    find("#select").hidden = false;
    if (preservePicker && (choosing || suspended)) {
      suspended ||= choosing;
      return;
    }
    choosing = suspended = "";
    input.value = directory.value = "";
    candidates = [];
    offset = skipped = 0;
    emptyFolder = false;
    summary.textContent = excluded.textContent = "";
    progress.hidden = true;
    run.textContent = "バックアップ開始";
    cancel.textContent = "取り消す";
    cancel.disabled = false;
  }
  function count() {
    let selected = 0,
      available = 0,
      bytes = 0;
    for (const c of candidates) {
      if (c.done) continue;
      available++;
      if (c.checked) {
        selected++;
        bytes += c.file.size;
      }
    }
    all.indeterminate = selected > 0 && selected < available;
    all.checked = selected > 0 && selected === available;
    all.disabled = !!controller || !available;
    clearFiles.disabled = pick.disabled = folder.disabled = !!controller;
    summary.textContent = `${selected}件 ・ ${size(bytes)}`;
    run.disabled = !selected;
  }
  function render() {
    list.replaceChildren();
    list.scrollTop = 0;
    const end = Math.min(offset + pageSize, candidates.length);
    find("#pages").hidden = candidates.length <= pageSize;
    find("#range").textContent =
      `${offset + 1}–${end} / ${candidates.length}件`;
    back.disabled = !offset;
    next.disabled = end === candidates.length;
    for (const c of candidates.slice(offset, end)) {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = c.checked;
      box.disabled = c.done || !!controller;
      box.onchange = () => {
        c.checked = box.checked;
        count();
      };
      const state = document.createElement("span");
      state.textContent = c.status ?? size(c.file.size);
      label.append(box, c.file.webkitRelativePath || c.file.name, state);
      list.append(label);
    }
  }
  function ready() {
    // Mobile file pickers can hide the page. Resume only for the same member.
    if (suspended && suspended !== member()) clear();
    suspended = "";
    pick.disabled = folder.disabled = false;
    if (!candidates.length && !skipped && !emptyFolder) return;
    panel.hidden = false;
    find("#library").hidden = true;
    find("#select").hidden = true;
    excluded.hidden = !skipped && !emptyFolder;
    excluded.textContent = [
      emptyFolder ? "選んだフォルダにファイルがありません。" : "",
      skipped ? `対象外 ${skipped}件（非対応形式・空・15 GB超）` : "",
    ].join("");
    render();
    count();
  }
  clearFiles.onclick = () => {
    if (candidates.some((c) => c.done)) return void refresh();
    clear();
    ready();
  };
  all.onchange = () => {
    for (const c of candidates) if (!c.done) c.checked = all.checked;
    render();
    count();
  };
  back.onclick = () => {
    offset -= pageSize;
    render();
  };
  next.onclick = () => {
    offset += pageSize;
    render();
  };
  for (const [button, source] of [
    [pick, input],
    [folder, directory],
  ] as const) {
    let openedBy = "";
    button.onclick = () => {
      openedBy = choosing = member();
      source.click();
    };
    source.oncancel = () => {
      openedBy = choosing = "";
    };
    source.onchange = () => {
      const active = member() || suspended;
      const changed = openedBy && openedBy !== active;
      openedBy = choosing = "";
      if (controller || !active || changed) {
        source.value = "";
        return;
      }
      if (!source.files) return;
      emptyFolder = source === directory && !source.files.length;
      for (const file of source.files) {
        const type = format(file);
        if (!type || !file.size || file.size > maxFile) {
          skipped++;
          continue;
        }
        candidates.push({ file, type, checked: true, done: false });
      }
      source.value = "";
      progress.hidden = true;
      if (member()) ready();
    };
  }
  cancel.onclick = () => {
    void refresh();
  };
  run.onclick = async () => {
    if (controller) {
      controller.abort();
      return;
    }
    if (!member() || panel.hidden) return;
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
    const chosen = candidates.filter((c) => c.checked && !c.done);
    count();
    render();
    run.textContent = "一時停止";
    cancel.disabled = true;
    progress.hidden = false;
    progress.max = chosen.reduce((n, c) => n + c.file.size, 0) || 1;
    progress.value = 0;
    let sent = 0;
    for (const [index, c] of chosen.entries()) {
      const { file, type } = c;
      try {
        const describe = (text: string) => {
          summary.textContent = `${index + 1}/${chosen.length}件 ・ ${file.name} ・ ${text}`;
        };
        describe("照合中");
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
            describe(`${size(offset)} / ${size(file.size)}`);
            progress.value = sent + offset;
            await send(base + i, file.slice(offset, offset + block));
            signal.throwIfAborted();
          }
          describe("保存を確認中");
          await send(`${base}finish`, await thumbnail(file, type));
          signal.throwIfAborted();
        }
        c.done = true;
        c.checked = false;
        delete c.hashes;
        c.status = start.complete ? "保存済み" : "完了";
        sent += file.size;
        progress.value = sent;
      } catch (error) {
        if (current !== generation) return;
        offset = Math.floor(candidates.indexOf(c) / pageSize) * pageSize;
        c.status = signal.aborted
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
    render();
    count();
    if (run.disabled) {
      summary.textContent = `完了・保存済み ${candidates.filter((c) => c.done).length}件`;
      run.textContent = "バックアップ開始";
    } else {
      summary.textContent = "未完了の項目は再開できます";
      run.textContent = "再開";
    }
  };
  return { clear, ready };
}
