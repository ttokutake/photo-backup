import { allowedEmails, uuid } from "../server/config.ts";
import {
  activeVersion,
  check,
  hash,
  login,
  reader,
  scope,
  target,
  trial,
  workerMetadata,
} from "./access.mjs";

// 本人だけが使った目録に限定する。再登録で変わる stamp は初期化と同じ文で消費する。
// 予約の追加・確定、パート進行、共有変更を検知したら消去しない。
const snapshot = `SELECT json_array(stamp,
  (SELECT used FROM usage WHERE id=1),
  (SELECT count(*) FROM media),
  (SELECT count(*) FROM media WHERE ready=1),
  (SELECT count(recipient) FROM media),
  (SELECT coalesce(sum(length(pending)),0) FROM media))
FROM identities i
WHERE (SELECT count(*) FROM identities)=1
 AND NOT EXISTS (SELECT 1 FROM media WHERE owner<>i.slot)
 AND (SELECT count(*) FROM usage WHERE id=1)=1
 AND (SELECT epoch FROM generation WHERE id=1)=?
 AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger'
   AND name='reset_catalog' AND tbl_name='catalog_reset')`;
const consume = `INSERT INTO catalog_reset(confirmation)
 SELECT 'RESET PHOTO BACKUP' WHERE (${snapshot})=? RETURNING 1`;
const empty = `SELECT (SELECT count(*) FROM media)=0
 AND (SELECT count(*) FROM generation)=0 AND (SELECT count(*) FROM identities)=0
 AND (SELECT count(*) FROM catalog_reset)=0 AND (SELECT used FROM usage WHERE id=1)=0`;

// 公開ログは固定文だけ。API の応答・スタンプ・識別子・エラー本文は出さない。
export async function clearTrial(env, request = fetch, trust) {
  let stage = "GUARD";
  try {
    check(trial(env));

    const t = target(env);
    const pair = allowedEmails(env.ACCESS_ALLOWED_EMAILS_JSON);
    check(pair);
    const get = reader(env, env.CLOUDFLARE_API_TOKEN, request);
    const worker = await workerMetadata(get, t, trust);
    const active = await activeVersion(get, {}, undefined, true);
    check(
      scope(env, env.AUDIENCE, env.TIME, { ...worker, active }) === env.SCOPE,
    );
    await login(worker.host, request);
    function fresh() {
      const age = Date.now() - Number(env.TIME);
      check(age >= 0 && age < 300000);
    }
    fresh();
    const name = hash(
      JSON.stringify(["photo-catalog-v1", `sha256:${env.AUDIENCE}`, ...pair]),
    );
    const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/durable_objects/namespaces/${active.namespace}/query/v2`;
    async function query(sql, params = []) {
      const res = await request(url, {
        method: "POST",
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          durable_object_name: name,
          jurisdiction: "none",
          queries: [{ sql, params }],
        }),
      });
      if (
        stage === "PRECHECK" &&
        [400, 401, 403, 404, 429].includes(res.status)
      )
        stage = `PRECHECK_HTTP_${res.status}`;
      check(res.status === 200 && !res.redirected);
      const body = await res.json();
      check(
        body.success === true &&
          !body.result?.error &&
          !body.errors?.length &&
          body.result.results.length === 1,
      );
      const { rows } = body.result.results[0];
      if (stage === "PRECHECK" && Array.isArray(rows) && rows.length === 0)
        stage = "NOT_ELIGIBLE";
      check(
        Array.isArray(rows) &&
          rows.length === 1 &&
          Array.isArray(rows[0]) &&
          rows[0].length === 1,
      );
      return rows[0][0];
    }
    stage = "PRECHECK";
    const before = await query(snapshot, [t.SHARE_EPOCH]);
    check(typeof before === "string");
    const values = JSON.parse(before);
    check(
      Array.isArray(values) &&
        values.length === 6 &&
        uuid.test(values[0]) &&
        values.slice(1).every((n) => Number.isSafeInteger(n) && n >= 0),
    );
    fresh();
    stage = "UNCONFIRMED";
    let acknowledged = false;
    try {
      acknowledged =
        String(await query(consume, [t.SHARE_EPOCH, before])) === "1";
    } catch {
      /* 応答を失っても再送せず、空になったかだけを照会する。 */
    }
    const cleared = String(await query(empty)) === "1";
    if (!acknowledged && cleared) stage = "EMPTY_WITHOUT_RECEIPT";
    check(acknowledged && cleared);
  } catch {
    throw Error(`TRIAL_${stage}`);
  }
}
if (import.meta.main) {
  try {
    await clearTrial(process.env);
    console.log("Trial catalog reset confirmed empty");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
