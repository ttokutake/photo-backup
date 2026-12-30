export function initialize(sql: SqlStorage) {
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
}
