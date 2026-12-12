// node:sqlite adapter (self-hosted Node entry).
import { DatabaseSync } from "node:sqlite";
import type { SqlExecutor } from "./store.ts";

export function nodeSqliteExecutor(path: string): SqlExecutor {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  return {
    async run(sql, params = []) {
      db.prepare(sql).run(...(params as never[]));
    },
    async get(sql, params = []) {
      return (db.prepare(sql).get(...(params as never[])) as never) ?? null;
    },
    async all(sql, params = []) {
      return db.prepare(sql).all(...(params as never[])) as never[];
    },
  };
}
