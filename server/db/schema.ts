export const retention = 7 * 86400000;
// 既存の保存日は撮影日不明の中でのみ並び順に使う。
export const calendarKey =
  "coalesce('1'||substr(json_extract(data,'$.captured'),1,19),'0'||json_extract(data,'$.date'))";
export function initialize(storage: DurableObjectStorage) {
  const { sql, kv } = storage;
  storage.transactionSync(() => {
    schema(sql);
    for (const slot of ["a", "b"]) {
      const key = `identity:${slot}`;
      const subject = kv.get(key);
      if (subject === undefined) continue;
      if (
        typeof subject !== "string" ||
        !/^[a-f0-9]{64}$/.test(subject) ||
        !bind(sql, slot, subject) ||
        !kv.delete(key)
      )
        throw Error("Invalid legacy identity");
    }
  });
}

// 同じアカウントでも初期化後の再登録をスタンプで区別する。
export function bind(
  sql: SqlStorage,
  slot: string,
  subject: string,
  expected?: string | null,
) {
  const known = sql
    .exec<{ subject: string; stamp: string }>(
      "SELECT subject,stamp FROM identities WHERE slot=?",
      slot,
    )
    .toArray()[0];
  if (expected != null && known?.stamp !== expected) return;
  if (known) return known.subject === subject ? known.stamp : undefined;
  return sql
    .exec<{ stamp: string }>(
      "INSERT INTO identities(slot,subject,stamp) VALUES(?,?,?) ON CONFLICT(subject) DO NOTHING RETURNING stamp",
      slot,
      subject,
      crypto.randomUUID(),
    )
    .toArray()[0]?.stamp;
}

function schema(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS media(
 id TEXT PRIMARY KEY,owner TEXT NOT NULL, digest TEXT NOT NULL,
 recipient TEXT, reserved INTEGER NOT NULL, ready INTEGER NOT NULL,
 data TEXT NOT NULL, pending TEXT, UNIQUE(owner,digest))`);

  sql.exec(
    "CREATE INDEX IF NOT EXISTS by_date ON media(ready,json_extract(data,'$.date') DESC,id DESC)",
  );
  sql.exec(
    `CREATE INDEX IF NOT EXISTS by_capture ON media(ready,${calendarKey} DESC,id DESC)`,
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY,used INTEGER NOT NULL)",
  );
  sql.exec(
    "INSERT OR IGNORE INTO usage SELECT 1,coalesce(sum(reserved),0) FROM media",
  );
  sql.exec(`CREATE TRIGGER IF NOT EXISTS reserve AFTER INSERT ON media BEGIN
    UPDATE usage SET used=used+NEW.reserved WHERE id=1;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS settle AFTER UPDATE OF reserved ON media BEGIN
    UPDATE usage SET used=used+NEW.reserved-OLD.reserved WHERE id=1;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS release_pending AFTER DELETE ON media WHEN OLD.ready=0 BEGIN
    UPDATE usage SET used=used-OLD.reserved WHERE id=1;
  END`);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS generation(id INTEGER PRIMARY KEY, epoch TEXT NOT NULL)",
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS identities(
    slot TEXT PRIMARY KEY NOT NULL CHECK(slot IN ('a','b')),
    subject TEXT NOT NULL UNIQUE,
    stamp TEXT NOT NULL)`);
  // 時刻のない旧予約は移行時点から丸七日間保護する。
  sql.exec(
    "CREATE TABLE IF NOT EXISTS expiry(id TEXT PRIMARY KEY, due INTEGER NOT NULL, cleaning INTEGER NOT NULL DEFAULT 0)",
  );
  sql.exec("CREATE INDEX IF NOT EXISTS by_expiry ON expiry(due)");
  sql.exec(
    "INSERT OR IGNORE INTO expiry(id,due) SELECT id,? FROM media WHERE ready=0",
    Date.now() + retention,
  );
  sql.exec(`CREATE TRIGGER IF NOT EXISTS forget_expiry AFTER DELETE ON media BEGIN
    DELETE FROM expiry WHERE id=OLD.id;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS finished AFTER UPDATE OF ready ON media WHEN NEW.ready=1 BEGIN
    DELETE FROM expiry WHERE id=NEW.id;
  END`);
  // Data Studio は文ごとに別のリクエストを送る。明示的な 1 コマンドで
  // 目録全体を消去し、失敗時は一切変更を残さない。
  sql.exec(`CREATE TABLE IF NOT EXISTS catalog_reset(
    confirmation TEXT NOT NULL CHECK(confirmation='RESET PHOTO BACKUP'))`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS reset_catalog AFTER INSERT ON catalog_reset BEGIN
    DELETE FROM media;
    DELETE FROM identities;
    DELETE FROM generation;
    UPDATE usage SET used=0 WHERE id=1;
    DELETE FROM catalog_reset;
  END`);
}
