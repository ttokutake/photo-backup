import { deepStrictEqual, ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

// Static Assets' internal router drops ctx.access. Only embed the PWA shell.
const paths = [
  "icon-180.png",
  "icon-192.png",
  "icon-512.png",
  "index.html",
  "manifest.webmanifest",
];
ok(lstatSync("dist").isDirectory());
deepStrictEqual(readdirSync("dist").sort(), ["assets", ...paths]);
ok(lstatSync("dist/assets").isDirectory());
const built = readdirSync("dist/assets").sort();
deepStrictEqual(
  built.map((name) => /^index-[\w-]+\.(css|js)$/.exec(name)?.[1]).sort(),
  ["css", "js"],
);
const types = {
  html: "text/html",
  webmanifest: "application/manifest+json",
  png: "image/png",
  css: "text/css",
  js: "text/javascript",
};
const entries = [...paths, ...built.map((name) => `assets/${name}`)].map(
  (name) => {
    const path = `dist/${name}`;
    ok(lstatSync(path).isFile());
    const bytes = readFileSync(path);
    const type = types[name.split(".").pop()];
    const png = type === "image/png";
    return [
      name === "index.html" ? "/" : `/${name}`,
      {
        type: png ? type : `${type}; charset=utf-8`,
        body: bytes.toString(png ? "base64" : "utf8"),
        etag: `W/"${createHash("sha256").update(bytes).digest("hex")}"`,
      },
    ];
  },
);
mkdirSync(".worker", { recursive: true });
writeFileSync(
  ".worker/assets.js",
  `export const assets=new Map(${JSON.stringify(entries)});\n`,
);
