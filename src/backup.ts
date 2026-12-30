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
  sent?: number;
};
function size(n: number) {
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
  send: (path: string, body: BodyInit, method?: string) => Promise<Receipt>,
  signal: AbortSignal,
  describe: (text: string) => void,
  acknowledge: (bytes: number) => void,
) {
  const manifest = JSON.stringify({
    title: file.name,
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
      // Always re-read the owner's receipt before repeating an uncertain PUT.
      describe(
        attempt ? "再試行 ・ 保存状況を確認中" : "保存済みの原本と照合中",
      );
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
      const base = `/api/uploads/${id}/`;
      for (let i = start.next; i < hashes.length; i++) {
        const offset = i * block;
        describe(
          `送信中 ・ ${size(file.size)}（${i + 1}/${hashes.length}分割）`,
        );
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
  const scanning = find("#scanning");
  const details = find("#details");
  const stage = find("#stage");
  const currentFile = find("#current");
  const results = find("#results");
  const volume = find("#volume");
  const rows = new Map<Candidate, HTMLSpanElement>();
  let scan: FileList | null = null;
  const pageSize = 50;
  let offset = 0;
  let skipped = 0;
  let candidates: Candidate[] = [];
  let controller: AbortController | undefined;
  let generation = 0;
  let choosing = "";
  let suspended = "";
  let emptyFolder = false;
  const wifi = find<HTMLInputElement>("#wifi");
  const settings = find<HTMLDialogElement>("#settings");
  const openSettings = find<HTMLButtonElement>("#openSettings");
  const notice = find("#networkStatus");
  const warning = find("#connection");
  openSettings.onclick = () => {
    checkConnection();
    settings.showModal();
  };
  const preferenceKey = () => `photo-backup:wifi:${member()}`;
  let temporary = false;
  let preferenceOwner = "";
  const network = () =>
    (
      navigator as Navigator & {
        connection?: EventTarget & { type?: string };
      }
    ).connection;
  const blocked = () =>
    !navigator.onLine || (wifi.checked && network()?.type !== "wifi");
  function checkConnection() {
    const type = network()?.type;
    notice.textContent = !navigator.onLine
      ? "オフラインです。接続後に操作してください。"
      : !wifi.checked
        ? "Wi-Fi 制限なし ・ モバイル通信料にご注意ください。"
        : type === "wifi"
          ? "Wi-Fi 接続を確認しました。"
          : !type || type === "unknown"
            ? "Wi-Fi を確認できないため送信を停止しています。端末のモバイルデータ通信をオフにしてから制限を解除してください。"
            : "Wi-Fi 未接続のため送信できません。";
    if (temporary)
      notice.textContent += " 設定を保存できません。次回も確認してください。";
    warning.hidden = !blocked() && !temporary;
    warning.textContent = warning.hidden ? "" : notice.textContent;
    if (controller && blocked()) {
      controller.abort("connection");
      run.disabled = true;
      stage.textContent = "接続が変わったため停止中…";
    } else if (!controller && !panel.hidden) count();
  }
  function loadPreference() {
    if (temporary && preferenceOwner === member()) return;
    preferenceOwner = member();
    try {
      wifi.checked = localStorage.getItem(preferenceKey()) === "1";
      temporary = false;
    } catch {
      // The previous preference cannot be verified. Require a conscious choice.
      wifi.checked = temporary = true;
    }
  }
  wifi.onchange = () => {
    if (
      !wifi.checked &&
      !window.confirm(
        "Wi-Fi 制限を解除するとモバイル通信料がかかる場合があります。この端末で制限を解除しますか？",
      )
    ) {
      wifi.checked = true;
      return;
    }
    try {
      localStorage.setItem(preferenceKey(), wifi.checked ? "1" : "0");
      temporary = false;
    } catch {
      temporary = true;
    }
    checkConnection();
  };
  // A restriction enabled in another tab takes effect here too. Never relax
  // a running upload because another tab disabled its own restriction.
  window.addEventListener("storage", (event) => {
    if (event.key === preferenceKey() && event.newValue === "1") {
      wifi.checked = true;
      checkConnection();
    }
  });
  network()?.addEventListener("change", checkConnection);
  window.addEventListener("offline", checkConnection);
  window.addEventListener("online", checkConnection);
  checkConnection();
  function clear(preservePicker = false) {
    generation++;
    settings.close();
    openSettings.disabled = true;
    wifi.disabled = false;
    if (controller) {
      controller.abort();
      stage.textContent = "画面を離れたため中断しました。再開できます。";
      run.textContent = "再開";
    }
    cancel.disabled = false;
    rows.clear();
    controller = undefined;
    list.replaceChildren();
    panel.hidden = true;
    find("#library").hidden = false;
    pick.disabled = folder.disabled = true;
    find("#select").hidden = false;
    scanning.hidden = true;
    if (
      preservePicker &&
      (choosing || suspended || scan || candidates.length)
    ) {
      suspended ||= choosing || member();
      return;
    }
    scan = null;
    choosing = suspended = "";
    input.value = directory.value = "";
    candidates = [];
    offset = skipped = 0;
    emptyFolder = false;
    summary.textContent = excluded.textContent = "";
    details.hidden = true;
    currentFile.textContent =
      stage.textContent =
      results.textContent =
      volume.textContent =
        "";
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
    if (details.hidden) summary.textContent = `${selected}件 ・ ${size(bytes)}`;
    run.disabled = !selected || (!controller && blocked());
  }
  function changeSelection() {
    details.hidden = true;
    run.textContent = "バックアップ開始";
    checkConnection();
  }
  function showStatus(row: HTMLSpanElement, c: Candidate) {
    row.textContent = c.status ?? size(c.file.size);
    if (c.done)
      row.dataset.saved = c.status === "保存済み" ? "existing" : "new";
  }
  function render() {
    rows.clear();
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
        changeSelection();
      };
      const state = document.createElement("span");
      rows.set(c, state);
      showStatus(state, c);
      label.append(box, c.file.webkitRelativePath || c.file.name, state);
      list.append(label);
    }
  }
  function ready() {
    // Mobile file pickers can hide the page. Resume only for the same member.
    if (suspended && suspended !== member()) clear();
    suspended = "";
    loadPreference();
    scanning.hidden = !choosing && !scan;
    if (scan) return;
    openSettings.disabled = pick.disabled = folder.disabled = false;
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
    checkConnection();
  }
  clearFiles.onclick = () => {
    if (candidates.some((c) => c.done)) return void refresh();
    clear();
    ready();
  };
  all.onchange = () => {
    for (const c of candidates) if (!c.done) c.checked = all.checked;
    render();
    changeSelection();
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
      scanning.textContent =
        "端末からのファイル一覧を待っています。まだ送信していません。";
      scanning.hidden = false;
      source.click();
    };
    source.oncancel = () => {
      scanning.hidden = true;
      openedBy = choosing = "";
    };
    source.onchange = async () => {
      const active = member() || suspended;
      const changed = openedBy && openedBy !== active;
      openedBy = choosing = "";
      const files = source.files;
      if (scan) return;
      scanning.hidden = true;
      if (!files || controller || !active || changed) {
        source.value = "";
        return;
      }
      scan = files;
      openSettings.disabled =
        pick.disabled =
        folder.disabled =
        run.disabled =
          true;
      panel.hidden = true;
      scanning.hidden = !member();
      const total = files.length;
      emptyFolder = source === directory && !total;
      // Give the browser time to paint between batches, without opening files.
      let last = 0;
      for (let i = 0; i < total; i++) {
        if (
          total > 250 &&
          i % 100 === 0 &&
          (!i || performance.now() - last >= 40)
        ) {
          scanning.textContent = `候補を確認中 ${i} / ${total}件 ・ 未送信`;
          await new Promise((resolve) => setTimeout(resolve, 16));
          if (files !== scan) return;
          last = performance.now();
        }
        const file = files[i];
        const type = format(file);
        if (!type || !file.size || file.size > maxFile) {
          skipped++;
          continue;
        }
        candidates.push({ file, type, checked: true, done: false });
      }
      source.value = "";
      scan = null;
      scanning.hidden = details.hidden = true;
      run.textContent = "バックアップ開始";
      if (member()) ready();
    };
  }
  cancel.onclick = () => {
    void refresh();
  };
  run.onclick = async () => {
    if (controller) {
      controller.abort();
      run.disabled = true;
      stage.textContent = "停止中…";
      return;
    }
    if (!member() || panel.hidden || scan || run.disabled) return;
    checkConnection();
    if (blocked()) return;
    const current = generation;
    controller = new AbortController();
    const { signal } = controller;
    const who = member();
    const send = async (
      path: string,
      body: BodyInit,
      method = "PUT",
    ): Promise<Receipt> => {
      if (!signal.aborted && blocked()) checkConnection();
      signal.throwIfAborted();
      try {
        const result = await fetch(path, {
          method,
          body,
          headers: { "X-Photo-Member": who },
          // A login redirect must not look like a transient network error.
          redirect: "manual",
          signal,
        });
        if ([408, 429, 500, 502, 503, 504].includes(result.status))
          throw new TransientFailure(result.headers.get("Retry-After"));
        if (!result.ok) throw Error(String(result.status));
        return await result.json();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TypeError) throw new TransientFailure();
        throw error;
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
    details.hidden = false;
    progress.max = total;
    const updateVolume = () => {
      volume.textContent = `処理済み ${size(processedBytes)} / ${size(bytes)}\n原本の送信確認済み ${size(sent)}`;
    };
    const update = (failed = 0) => {
      const processed = saved + duplicates;
      progress.value = processed;
      summary.textContent = `処理済み ${processed} / ${total}件（${Math.floor((processed * 100) / total)}%）`;
      results.textContent = `新規 ${saved} ・ 保存済み ${duplicates} ・ 失敗 ${failed}`;
      updateVolume();
    };
    update();
    count();
    render();
    run.textContent = "一時停止";
    openSettings.disabled = wifi.disabled = cancel.disabled = true;
    find("#meter").scrollIntoView({ block: "start" });
    for (const c of chosen) {
      const { file, type } = c;
      try {
        currentFile.textContent = `${saved + duplicates + 1}件目 ・ ${file.name}`;
        const activeRow = rows.get(c);
        if (activeRow) activeRow.textContent = "処理中";
        const describe = (text: string) => {
          if (current === generation && !signal.aborted)
            stage.textContent = text;
        };
        describe("内容を確認中");
        let lastPercent = 0;
        c.hashes ??= await fingerprint(file, signal, (n) => {
          const percent = Math.floor((n * 100) / file.size);
          if (lastPercent !== percent) describe(`内容を確認中 ${percent}%`);
          lastPercent = percent;
        });
        const duplicate = await upload(
          file,
          type,
          c.hashes,
          send,
          signal,
          describe,
          (acknowledged) => {
            c.sent = (c.sent ?? 0) + acknowledged;
            sent += acknowledged;
            updateVolume();
          },
        );
        signal.throwIfAborted();
        c.done = true;
        c.checked = false;
        delete c.hashes;
        c.status = duplicate ? "保存済み" : "完了";
        processedBytes += file.size;
        if (duplicate) duplicates++;
        else saved++;
        const row = rows.get(c);
        if (row) {
          showStatus(row, c);
          const box = row.parentElement?.querySelector("input");
          if (box) box.checked = false;
        }
        update();
      } catch (error) {
        if (current !== generation) return;
        offset = Math.floor(candidates.indexOf(c) / pageSize) * pageSize;
        c.status = signal.aborted
          ? "一時停止"
          : error instanceof Error && error.message === "507"
            ? "容量不足"
            : "未完了";
        stage.textContent =
          signal.reason === "connection"
            ? "接続が変わったため中断しました。接続後に再開を押してください。"
            : signal.aborted
              ? "一時停止しました"
              : c.status === "容量不足"
                ? "容量不足のため停止しました"
                : error instanceof TransientFailure
                  ? "自動再試行を停止しました。時間をおいて再開してください。"
                  : "処理に失敗しました。接続やファイルを確認してください。";
        update(signal.aborted ? 0 : 1);
        break;
      }
    }
    if (current !== generation) return;
    controller = undefined;
    openSettings.disabled = wifi.disabled = cancel.disabled = false;
    checkConnection();
    cancel.textContent = "一覧へ";
    render();
    if (saved + duplicates === total) {
      summary.textContent = `完了・保存済み ${total}件`;
      currentFile.textContent = "";
      stage.textContent = "処理完了 100%";
      run.textContent = "バックアップ開始";
    } else {
      run.textContent = "再開";
    }
  };
  return { clear, ready };
}
