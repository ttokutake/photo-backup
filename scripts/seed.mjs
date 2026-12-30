import { copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";

mkdirSync(".seed", { recursive: true });
function copy(file) {
  copyFileSync(`tests/fixtures/${file}`, `.seed/${file}`);
  return statSync(`.seed/${file}`).size;
}
const catalog = [
  { id: "dawn", title: "夜明けの山", owner: "a", date: "2026-05-06" },
  {
    id: "dune",
    title: "夕暮れの砂丘",
    owner: "a",
    recipient: "b",
    date: "2026-05-06",
  },
  {
    id: "forest",
    title: "森の朝",
    owner: "b",
    recipient: "a",
    date: "2026-04-18",
  },
  { id: "night", title: "宵の月", owner: "b", date: "2026-04-02" },
].map((item) => {
  const video = item.id === "dune";
  return {
    ...item,
    kind: video ? "video" : "photo",
    bytes: copy(item.id + (video ? ".mp4" : ".jpg")),
    thumbnailBytes: copy(`${item.id}-thumb.jpg`),
  };
});
writeFileSync(".seed/catalog.json", JSON.stringify(catalog));
