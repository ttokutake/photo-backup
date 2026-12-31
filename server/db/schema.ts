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

// The stamp distinguishes a new registration after a reset, even for the same account.
export function bind(sql: SqlStorage, slot: string, subject: string) {
  const known = sql
    .exec<{ subject: string; stamp: string }>(
      "SELECT subject,stamp FROM identities WHERE slot=?",
      slot,
    )
    .toArray()[0];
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
  // Data Studio runs separate statements as separate requests. One explicit
  // command must clear the entire catalog or leave it completely unchanged.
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
