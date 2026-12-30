import type { Media } from "../shared/media";
import { backup } from "./backup";
import "./style.css";

function find<T extends HTMLElement>(selector: string) {
  const node = document.querySelector<T>(selector);
  if (!node) throw Error(selector);
  return node;
}
const more = find<HTMLButtonElement>("#more");
let cursor = "";
const gallery = find("#gallery");
const status = find("[role=status]");
const retry = find("#retry");
const dialog = find<HTMLDialogElement>("dialog");
const viewer = find("#viewer");
const download = find<HTMLAnchorElement>("a");
const filters = document.querySelectorAll<HTMLButtonElement>("nav button");
let member = "";
const picker = backup(find, () => member, refresh);
const share = find<HTMLButtonElement>("#share");
let filter = 0;
let items: Media[] = [];
let pending: AbortController | undefined;

const select = find<HTMLButtonElement>("#select");
const selection = find("#selection");
const inspect = find<HTMLButtonElement>("#inspect");
const chosen = new Set<string>();
const previous = find<HTMLButtonElement>("#prev");
const next = find<HTMLButtonElement>("#next");
let shown: Media[] = [];
function updateSelection() {
  find("output").textContent = `${chosen.size}件選択中`;
  inspect.disabled = !chosen.size;
  select.textContent = selection.hidden ? "選択" : "キャンセル";
  for (const button of gallery.querySelectorAll("button")) {
    if (selection.hidden) button.removeAttribute("aria-pressed");
    else
      button.setAttribute(
        "aria-pressed",
        String(chosen.has(button.dataset.id ?? "")),
      );
  }
}
select.onclick = () => {
  selection.hidden = !selection.hidden;
  find("nav").hidden = !selection.hidden;
  chosen.clear();
  updateSelection();
};
inspect.onclick = () =>
  show(
    shown.filter((item) => chosen.has(item.id)),
    0,
  );
function show(group: Media[], index: number) {
  const item = group[index];
  release();
  previous.disabled = index === 0;
  next.disabled = index === group.length - 1;
  previous.onclick = () => show(group, index - 1);
  next.onclick = () => show(group, index + 1);
  share.hidden = !item.mine;
  share.disabled = false;
  share.textContent = item.shared ? "共有を解除" : "相手に共有";
  share.onclick = async () => {
    share.disabled = true;
    try {
      const result = await fetch(`/api/media/${item.id}/share`, {
        method: item.shared ? "DELETE" : "PUT",
        headers: { "X-Photo-Member": member },
        redirect: "error",
      });
      if (!result.ok) throw Error();
      await refresh();
    } catch {
      share.textContent = "失敗・更新してください";
    }
  };
  const path = `/api/media/${item.id}/`;
  find("#title").textContent = item.title;
  const media = document.createElement(item.kind === "video" ? "video" : "img");
  if (media instanceof HTMLVideoElement) {
    media.controls = true;
    media.playsInline = true;
    media.muted = true;
    media.autoplay = true;
  } else media.alt = item.title;
  media.onerror = () => {
    if (viewer.contains(media))
      viewer.textContent = "読み込めません。一覧を再読み込みしてください。";
  };
  media.src = `${path}original`;
  viewer.replaceChildren(media);
  download.href = `${path}download`;
  if (!dialog.open) dialog.showModal();
}
function release() {
  const video = viewer.querySelector("video");
  viewer.replaceChildren();
  video?.removeAttribute("src");
  video?.load();
  download.removeAttribute("href");
  find("#title").textContent = "プレビュー";
  share.onclick = null;
  previous.onclick = null;
  next.onclick = null;
}
dialog.onclose = release;

function render() {
  for (const [i, button] of filters.entries())
    button.setAttribute("aria-pressed", String(i === filter));
  shown = items.filter(
    (item) =>
      [true, item.kind === "photo", item.kind === "video", item.shared][filter],
  );
  select.disabled = !shown.length;
  status.textContent = shown.length ? "" : "表示できる項目がありません";
  const ids = new Set(shown.map((item) => item.id));
  for (const button of gallery.querySelectorAll("button"))
    button.hidden = !ids.has(button.dataset.id ?? "");
  for (const section of gallery.querySelectorAll("section"))
    section.hidden = !section.querySelector("button:not([hidden])");
}
filters.forEach((button, i) => {
  button.onclick = () => {
    filter = i;
    render();
  };
});
function populate(data: Media[]) {
  for (const [date, group] of Object.entries(
    Object.groupBy(data, (item) => item.date),
  )) {
    const last = gallery.lastElementChild;
    const section =
      last instanceof HTMLElement && last.dataset.date === date
        ? last
        : document.createElement("section");
    if (!section.dataset.date) {
      section.dataset.date = date;
      const heading = document.createElement("h2");
      heading.textContent = new Date(`${date}T00:00:00`).toLocaleDateString(
        "ja-JP",
        { dateStyle: "long" },
      );
      section.append(heading);
      gallery.append(section);
    }
    for (const item of group ?? []) {
      const button = document.createElement("button");
      button.dataset.id = item.id;
      button.onclick = () => {
        if (selection.hidden) return show(shown, shown.indexOf(item));
        if (chosen.has(item.id)) chosen.delete(item.id);
        else chosen.add(item.id);
        updateSelection();
      };
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      if (item.preview) img.src = `/api/media/${item.id}/thumb`;
      img.onerror = () => {
        img.alt = "プレビューなし";
      };
      const label = document.createElement("span");
      label.textContent = (item.kind === "video" ? "▶ " : "") + item.title;
      if (item.preview) button.append(img);
      button.append(label);
      if (item.shared) {
        const badge = document.createElement("small");
        badge.textContent = "共有中";
        button.append(badge);
      }
      section.append(button);
    }
  }
  render();
}
function clear(preservePicker = false) {
  pending?.abort();
  picker.clear(preservePicker);
  member = "";
  dialog.close();
  release();
  gallery.replaceChildren();
  more.hidden = true;
  cursor = "";
  items = [];
  shown = [];
  chosen.clear();
  selection.hidden = true;
  find("nav").hidden = false;
  select.disabled = true;
  updateSelection();
  retry.hidden = true;
  filters.forEach((button) => {
    button.disabled = true;
  });
  status.textContent = "読み込み中…";
}
async function refresh() {
  return loadPage(false);
}
more.onclick = () => loadPage(true);
async function loadPage(append: boolean, preservePicker = false) {
  if (!append) clear(preservePicker);
  more.disabled = true;
  if (document.hidden) return;
  pending = new AbortController();
  const { signal } = pending;
  try {
    const result = await fetch(
      append ? `/api/media?before=${encodeURIComponent(cursor)}` : "/api/media",
      { signal, redirect: "error" },
    );
    if (signal.aborted) return;
    if (!result.ok) throw Error();
    const data: Media[] = await result.json();
    if (signal.aborted) return;
    const who = result.headers.get("X-Photo-Member");
    if (!who || (append && who !== member)) throw Error();
    const storage = result.headers.get("X-Photo-Storage");
    if (storage !== "local" && storage !== "b2") throw Error();
    find("header small").textContent =
      storage === "local" ? "合成データ" : "B2";
    find("#destination").textContent =
      storage === "local"
        ? "ローカル試験用です。合成データだけを選んでください。"
        : "開始すると非公開の B2 に送信します。";
    member = who;
    cursor = result.headers.get("X-Next") ?? "";
    more.hidden = !cursor;
    more.disabled = false;
    if (!append) picker.ready();
    items.push(...data);
    populate(data);
    if (!selection.hidden) updateSelection();
    filters.forEach((button) => {
      button.disabled = false;
    });
  } catch {
    if (signal.aborted) return;
    clear();
    status.textContent =
      "一覧を取得できません。ログイン状態と接続を確認してください。";
    retry.hidden = false;
  }
}
retry.onclick = refresh;
document.addEventListener("visibilitychange", () => loadPage(false, true));
window.addEventListener("pagehide", () => clear());
refresh();
find("#reload").onclick = () => location.reload();
