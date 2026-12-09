import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export let sqlite;
export function reset() {
  sqlite?.close();
  sqlite = new DatabaseSync(":memory:");
  for (const path of ["0000_yummy_magma.sql", "0001_rich_wasp.sql"]) sqlite.exec(readFileSync(new URL(`../drizzle/${path}`, import.meta.url), "utf8"));
  env.DB.beforeBatch = null;
}

class Statement {
  constructor(sql, params = []) { this.sql = sql; this.params = params; }
  bind(...params) {
    if (params.length > 100) throw new Error("D1 bound-parameter limit exceeded");
    return new Statement(this.sql, params);
  }
  execute() {
    const stmt = sqlite.prepare(this.sql);
    const results = stmt.all(...this.params);
    return { results, success: true, meta: {} };
  }
  async all() { return this.execute(); }
  async run() { return this.execute(); }
  async raw() {
    const stmt = sqlite.prepare(this.sql);
    return stmt.all(...this.params).map((row) => Object.values(row));
  }
}

export const env = { DB: {
  beforeBatch: null,
  prepare(sql) { return new Statement(sql); },
  async batch(statements) {
    const hook = this.beforeBatch; this.beforeBatch = null;
    if (hook) await hook();
    sqlite.exec("BEGIN");
    try { const results = statements.map((stmt) => stmt.execute()); sqlite.exec("COMMIT"); return results; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  },
} };
reset();
