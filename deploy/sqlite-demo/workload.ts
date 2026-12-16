// Synthetic traffic for the isolated, disposable demo stack. No caller SQL or identifiers.
import type { DatabaseSync } from "node:sqlite";

export function fixture(db: DatabaseSync) {
  db.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT);
    CREATE INDEX IF NOT EXISTS idx_name ON accounts(name);
    CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, account INTEGER, cents INTEGER);
    CREATE INDEX IF NOT EXISTS idx_pay ON payments(account);
    CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, n INTEGER);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5000)
      INSERT OR IGNORE INTO accounts SELECT i, i||'@example.invalid', 'Person '||i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 25000)
      INSERT OR IGNORE INTO payments SELECT i, i%5000+1, i%10000 FROM n;
    COMMIT;
  `);
  const steps = new Map(Object.entries({
    login: ["SELECT id FROM accounts WHERE email='991@example.invalid'", "SELECT * FROM accounts WHERE id=991", "SELECT id FROM accounts WHERE id IN (1,2,3)"],
    selectChurch: ["SELECT id FROM accounts WHERE id=101", "SELECT name FROM accounts WHERE id IN (101,102,103)"],
    people: ["SELECT * FROM accounts WHERE name >= 'Person 2' ORDER BY name LIMIT 25"],
    checkin: ["SELECT id FROM accounts WHERE id=78", "INSERT INTO visits VALUES(78,1) ON CONFLICT(id) DO UPDATE SET n=n+1 RETURNING id"],
    giving: ["SELECT sum(cents) FROM payments", "SELECT account,sum(cents) FROM payments GROUP BY account LIMIT 50"],
    lesson: Array.from({length:8}, (_, i) => "SELECT * FROM accounts WHERE id BETWEEN "+(1+i*100)+" AND "+(100+i*100))
  }).map(([name, sql]) => [name, sql.map(q => db.prepare(q))]));
  return (name: string, step: string) => {
    const queries = steps.get(name);
    if (!queries) return;
    if (step === "all") return queries.map(q => q.all());
    if (/^[0-7]$/.test(step)) return queries[Number(step)]?.all();
  };
}
