import type { Media } from "../shared/media";
import "./style.css";

function find<T extends HTMLElement>(selector: string) {
  const node = document.querySelector<T>(selector);
  if (!node) throw Error(selector);
  return node;
}
const gallery = find("#gallery");
const status = find("[role=status]");
const retry = find("#retry");
const dialog = find<HTMLDialogElement>("dialog");
const viewer = find("#viewer");
const download = find<HTMLAnchorElement>("a");
const filters = document.querySelectorAll<HTMLButtonElement>("nav button");
let filter = 0;
let items: Media[] = [];
let pending: AbortController | undefined;

function show(item: Media) {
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
  dialog.showModal();
}
function release() {
  const video = viewer.querySelector("video");
  viewer.replaceChildren();
  video?.removeAttribute("src");
  video?.load();
  download.removeAttribute("href");
}
dialog.onclose = release;

function render() {
  for (const [i, button] of filters.entries())
    button.setAttribute("aria-pressed", String(i === filter));
  const selected = items.filter(
    (item) =>
      [true, item.kind === "photo", item.kind === "video", item.shared][filter],
  );
  status.textContent = selected.length ? "" : "表示できる項目がありません";
  for (const button of gallery.querySelectorAll("button"))
    button.hidden = !selected.some((item) => item.id === button.dataset.id);
  for (const section of gallery.querySelectorAll("section"))
    section.hidden = !section.querySelector("button:not([hidden])");
}
filters.forEach((button, i) => {
  button.onclick = () => {
    filter = i;
    render();
  };
});
function populate() {
  for (const [date, group] of Object.entries(
    Object.groupBy(items, (item) => item.date),
  )) {
    const section = document.createElement("section");
    const heading = document.createElement("h2");
    heading.textContent = new Date(`${date}T00:00:00`).toLocaleDateString(
      "ja-JP",
      { dateStyle: "long" },
    );
    section.append(heading);
    for (const item of group ?? []) {
      const button = document.createElement("button");
      button.dataset.id = item.id;
      button.onclick = () => show(item);
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      img.src = `/api/media/${item.id}/thumb`;
      img.onerror = () => {
        img.alt = "プレビューなし";
      };
      const label = document.createElement("span");
      label.textContent = (item.kind === "video" ? "▶ " : "") + item.title;
      button.append(img, label);
      if (item.shared) {
        const badge = document.createElement("small");
        badge.textContent = "共有中";
        button.append(badge);
      }
      section.append(button);
    }
    gallery.append(section);
  }
  render();
}
function clear() {
  pending?.abort();
  dialog.close();
  release();
  gallery.replaceChildren();
  items = [];
  retry.hidden = true;
  filters.forEach((button) => {
    button.disabled = true;
  });
  status.textContent = "読み込み中…";
}
async function refresh() {
  clear();
  if (document.hidden) return;
  pending = new AbortController();
  const { signal } = pending;
  try {
    const result = await fetch("/api/media", { signal, redirect: "error" });
    if (signal.aborted) return;
    if (!result.ok) throw Error();
    const data: Media[] = await result.json();
    if (signal.aborted) return;
    items = data;
    populate();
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
document.addEventListener("visibilitychange", refresh);
window.addEventListener("pagehide", clear);
refresh();
find("#reload").onclick = () => location.reload();
