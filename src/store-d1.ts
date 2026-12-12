// Cloudflare D1 adapter (Workers entry).
// Minimal structural types so we don't depend on @cloudflare/workers-types.
import type { SqlExecutor } from "./store.ts";

export interface D1Like {
  prepare(sql: string): {
    bind(...params: unknown[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
      all<T>(): Promise<{ results: T[] }>;
    };
  };
}

export function d1Executor(d1: D1Like): SqlExecutor {
  return {
    async run(sql, params = []) {
      await d1.prepare(sql).bind(...params).run();
    },
    async get(sql, params = []) {
      return d1.prepare(sql).bind(...params).first();
    },
    async all(sql, params = []) {
      const { results } = await d1.prepare(sql).bind(...params).all();
      return results;
    },
  };
}
