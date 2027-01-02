import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { Readable } from "node:stream";
import { Miniflare } from "miniflare";
import { direct, experiment } from "./direct.mjs";
import { bindings, verified } from "./signature.mjs";
import { storage } from "./storage.mjs";

const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const catalog = JSON.parse(readFileSync(".seed/catalog.json", "utf8"));
const files = new Set(
  readdirSync(".seed").filter((name) => /\.(mp4|jpg)$/.test(name)),
);
const test = process.env.PHOTO_E2E === "1";
mkdirSync(".wrangler", { recursive: true });
const directory = test ? mkdtempSync(".wrangler/test-") : ".wrangler/s3";
const saved = storage(`${directory}/objects`);
const trial = test ? await direct(saved) : null;
async function object(request) {
  if (!(await verified(request))) return new Response(null, { status: 403 });
  const url = new URL(request.url);
  const file =
    url.pathname.split("/").pop() ||
    url.searchParams.get("prefix")?.split("/").pop();
  if (!file || !/^[a-z0-9-]+(?:\.[a-z0-9]+)?$/.test(file))
    return new Response(null, { status: 400 });
  if (!files.has(file)) {
    if (!test) return saved(request);
    const path = `.seed/${file}`;
    let fault = existsSync(`${path}.fault`)
      ? readFileSync(`${path}.fault`, "utf8")
      : "";
    const op = url.searchParams.has("versions")
      ? "versions"
      : request.method === "GET" &&
          new URL(request.url).searchParams.has("uploadId")
        ? "list"
        : request.method === "POST"
          ? new URL(request.url).searchParams.has("uploadId")
            ? "complete"
            : "create"
          : request.method;
    appendFileSync(`${path}.trace`, `${op}\n`);
    if (fault === `hold-${op}`) {
      for (
        let n = 0;
        n < 200 && readFileSync(`${path}.fault`, "utf8") === fault;
        n++
      )
        await new Promise((resolve) => setTimeout(resolve, 25));
      fault = readFileSync(`${path}.fault`, "utf8");
    }
    if (op === "GET" && (fault === "once-503" || fault === "once-404")) {
      unlinkSync(`${path}.fault`);
      return new Response(null, { status: fault === "once-503" ? 503 : 404 });
    }
    const range = request.headers.get("range");
    const part = /^bytes=([1-9]\d*)-(\d+)$/.exec(range);
    if (
      op === "GET" &&
      fault === "tail-503" &&
      part &&
      Number(part[2]) + 1 === statSync(`${directory}/objects/${file}`).size &&
      Number(part[2]) - Number(part[1]) < 1024 * 1024
    ) {
      unlinkSync(`${path}.fault`);
      return new Response(null, { status: 503 });
    }
    if (op === "GET" && fault === "wait-503")
      return new Response(null, {
        status: 503,
        headers: { "Retry-After": "60" },
      });
    if (op === "GET" && fault === "ignore-range" && range) {
      return saved(new Request(request.url));
    }
    if (fault === "reject" && op === "complete")
      return new Response("<Error><Code>InvalidPart</Code></Error>");
    if (fault === `forbid-${op}`) return new Response(null, { status: 403 });
    const result = await saved(request);
    if (fault === `lost-${op}`) return new Response(null, { status: 503 });
    if (fault === "wrong-range" && op === "GET")
      result.headers.set("Content-Range", "bytes 0-127/128");
    if (fault === "no-range" && op === "GET")
      result.headers.delete("Content-Range");
    if (fault === "wrong" && (op === "HEAD" || op === "GET"))
      result.headers.set("x-amz-meta-identity", "other");
    if (fault === "short" && (op === "HEAD" || op === "GET"))
      result.headers.set("content-length", "1");
    if (op === "GET")
      appendFileSync(
        ".seed/reads",
        `${result.headers.get("Content-Length")}\n`,
      );
    return result;
  }
  if (request.method !== "GET") return new Response(null, { status: 405 });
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
// 本人情報と合成目録を供給するのはループバックのテスト環境だけ。
const entry = `import worker from "./worker.js"
import {Household} from "./worker.js"
export {Household}
${trial ? `export const DirectHousehold=(${experiment.toString()})(Household)` : ""}
export class Unseeded extends Household {
 constructor(ctx,env){super(ctx,{...env,SEED:undefined})}
}
export default {async fetch(req,env){
 if(new URL(req.url).hostname!=="127.0.0.1")return new Response(null,{status:403})
 const user=${test ? 'req.headers.get("x-scenario") || "a"' : JSON.stringify(process.env.PHOTO_MEMBER === "b" ? "b" : "a")}
 if(${test} && user==="login-redirect" && new URL(req.url).pathname==="/api/uploads")return Response.redirect(new URL("/login",req.url).href,302)
 const address=name=>[name,"example.invalid"].join("@")
 const localName=user==="reassigned"?"a":user==="duplicate"?"b":user
 const index=user==="b"?"2":user==="reassigned"?"3":"1"
 const access={aud:user==="expired"?"old":"dev",async getIdentity(){return {email:user==="anonymous"?undefined:address(localName),user_uuid:index.repeat(8)+"-0000-4000-8000-"+index.repeat(12)}}}
 const emails=["a","b"].map(address)
 if(${test ? 'req.headers.has("x-reverse")' : "false"})emails.reverse()
 const space=${test ? 'req.headers.get("x-test-space") || "gallery"' : '"local"'}
 const HOUSEHOLD={getByName(name){return (${trial ? 'space.startsWith("direct-")?env.EXPERIMENT:' : ""}${test} && space.startsWith("trial-")?env.UNSEEDED:env.HOUSEHOLD).getByName(space==="local"?JSON.stringify(["a","b"]):JSON.stringify([space,name]))}}
 let reads=0
 const OBJECTS={fetch(...args){reads++;return env.OBJECTS.fetch(...args)}}
 const SHARE_EPOCH=${test ? 'req.headers.get("x-test-epoch") ?? "initial"' : '"initial"'}
 const result=await worker.fetch(req,{...env,SHARE_EPOCH,OBJECTS,AUD:"dev",ACCESS_ALLOWED_EMAILS_JSON:JSON.stringify(emails),HOUSEHOLD},{access})
 if(${test} && result.headers.has("ETag")){
  const media=new URL(req.url).pathname.startsWith("/api/")
  if(!media || result.status===304)await env.SHELL_LOG.fetch("https://local.invalid/",{method:"POST",body:media?"thumb304":result.status===304?"304":String((await result.clone().arrayBuffer()).byteLength)})
 }
 ${trial ? `if(req.headers.get("x-test-space")?.startsWith("direct-"))result.headers.set("Content-Security-Policy",result.headers.get("Content-Security-Policy")+"; connect-src 'self' ${trial.base}");` : ""}
 result.headers.set("X-Mock-Reads",String(reads))
 return result
}}`;
const runtime = new Miniflare({
  host: "127.0.0.1",
  port: 4176,
  cf: false,
  resourcePersistencePath: directory,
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
        exports: {
          ...(trial
            ? { DirectHousehold: { type: "durable-object", storage: "sqlite" } }
            : {}),
          Unseeded: { type: "durable-object", storage: "sqlite" },
          Household: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ...Object.fromEntries(
            Object.entries(bindings).map(([k, value]) => [
              k,
              { type: "text", value },
            ]),
          ),
          UNSEEDED: {
            type: "durable-object",
            worker: config.name,
            exportName: "Unseeded",
          },
          HOUSEHOLD: {
            type: "durable-object",
            worker: config.name,
            exportName: "Household",
          },
          SEED: { type: "text", value: JSON.stringify(catalog) },
          SHELL_LOG: {
            type: "fetcher",
            handler: async (req) => {
              appendFileSync(".seed/shell", `${await req.text()}\n`);
              return new Response(null);
            },
          },
          ...(trial
            ? {
                EXPERIMENT: {
                  type: "durable-object",
                  worker: config.name,
                  exportName: "DirectHousehold",
                },
                DIRECT: { type: "fetcher", handler: trial.handler },
              }
            : {}),
          OBJECTS: { type: "fetcher", handler: object },
        },
      },
    },
  ],
});
console.log((await runtime.ready).href);
