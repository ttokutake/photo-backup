import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";

mkdirSync(".seed", { recursive: true });
function copy(file: string) {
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
  const name = item.id + (video ? ".mp4" : ".jpg");
  const data = readFileSync(`tests/fixtures/${name}`);
  const part = createHash("sha256").update(data).digest("hex");
  return {
    ...item,
    digest: createHash("sha256")
      .update(JSON.stringify([1, data.length, [part]]))
      .digest("hex"),
    kind: video ? "video" : "photo",
    bytes: copy(name),
    thumbnailVersion: createHash("sha256")
      .update(
        item.id +
          ":" +
          createHash("sha256")
            .update(readFileSync(`tests/fixtures/${item.id}-thumb.jpg`))
            .digest("hex"),
      )
      .digest("hex"),
    thumbnailBytes: copy(`${item.id}-thumb.jpg`),
  };
});
writeFileSync(".seed/catalog.json", JSON.stringify(catalog));
