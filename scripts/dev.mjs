import {
  appendFileSync,
  createReadStream,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { Readable } from "node:stream";
import { Miniflare } from "miniflare";

const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const catalog = JSON.parse(readFileSync(".seed/catalog.json", "utf8"));
const files = new Set(
  readdirSync(".seed").filter((name) => /\.(mp4|jpg)$/.test(name)),
);
const assets = new Set([
  ...readdirSync("dist/assets").map((name) => `/assets/${name}`),
  ...readdirSync("public").map((name) => `/${name}`),
]);
function object(request) {
  const file = new URL(request.url).pathname.slice(1);
  if (!files.has(file)) return new Response(null, { status: 404 });
  const path = `.seed/${file}`;
  const size = statSync(path).size;
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range"));
  const start = range ? Number(range[1]) : 0;
  const end = range ? Number(range[2]) : size - 1;
  const headers = new Headers({ "Content-Length": String(end - start + 1) });
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  if (process.env.PHOTO_E2E === "1")
    appendFileSync(".seed/reads", `${String(end - start + 1)}\n`);
  return new Response(Readable.toWeb(createReadStream(path, { start, end })), {
    status: range ? 206 : 200,
    headers,
  });
}
function asset(request) {
  const path = new URL(request.url).pathname;
  if (path !== "/" && !assets.has(path))
    return new Response(null, { status: 404 });
  const type = path.endsWith(".png")
    ? "image/png"
    : path.endsWith(".webmanifest")
      ? "application/manifest+json"
      : path === "/"
        ? "text/html"
        : path.endsWith(".css")
          ? "text/css"
          : "text/javascript";
  return new Response(
    readFileSync(path === "/" ? "dist/index.html" : `dist${path}`),
    {
      headers: {
        "Content-Type": type === "image/png" ? type : `${type}; charset=utf-8`,
      },
    },
  );
}
// Only the loopback harness supplies identities and the synthetic catalog.
const entry = `import worker from "./worker.js"
export default {async fetch(req,env){
 if(new URL(req.url).hostname!=="127.0.0.1")return new Response(null,{status:403})
 const user=${process.env.PHOTO_E2E === "1" ? 'req.headers.get("x-scenario") || "a"' : '"a"'}
 const access={aud:user==="expired"?"old":"dev",async getIdentity(){return {user_uuid:user==="anonymous"?undefined:user==="revoked"?"a":user}}}
 const items=${JSON.stringify(catalog)}
 if(user==="revoked")for(const item of items)delete item.recipient
 let reads=0
 const OBJECTS={fetch(...args){reads++;return env.OBJECTS.fetch(...args)}}
 const result=await worker.fetch(req,{...env,OBJECTS,AUD:"dev",MEMBERS:["a","b"],CATALOG:items},{access})
 result.headers.set("X-Mock-Reads",String(reads))
 return result
}}`;
const runtime = new Miniflare({
  host: "127.0.0.1",
  port: 4176,
  cf: false,
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: config.name,
        compatibilityDate: config.compatibility_date,
        manifest: {
          mainModule: "local.js",
          modulesRoot: process.cwd(),
          modules: {
            "local.js": { type: "esm", contents: entry },
            "worker.js": {
              type: "esm",
              contents: readFileSync("bundle/worker.js", "utf8"),
            },
          },
        },
        env: {
          ASSETS: { type: "fetcher", handler: asset },
          OBJECTS: { type: "fetcher", handler: object },
        },
      },
    },
  ],
});
console.log((await runtime.ready).href);
