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
  for (const button of gallery.querySelectorAll("button"))
    button.hidden = !shown.some((item) => item.id === button.dataset.id);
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
      button.onclick = () => {
        if (selection.hidden) return show(shown, shown.indexOf(item));
        if (chosen.has(item.id)) chosen.delete(item.id);
        else chosen.add(item.id);
        updateSelection();
      };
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
