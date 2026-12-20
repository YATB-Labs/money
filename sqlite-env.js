import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { apiHandler } from "./mcp.js";

let hooksRegistered = false;

export function registerWorkerHooks({ htmlSource } = {}) {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const pageHtml = htmlSource ?? "<!doctype html><title>Money</title>";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return { shortCircuit: true, url: "test-stub:cloudflare-workers" };
      }
      if (specifier.endsWith(".html")) {
        return { shortCircuit: true, url: "test-stub:index-html" };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "test-stub:cloudflare-workers") {
        return {
          shortCircuit: true,
          format: "module",
          source: "export class WorkerEntrypoint {}",
        };
      }
      if (url === "test-stub:index-html") {
        return {
          shortCircuit: true,
          format: "module",
          source: `export default ${JSON.stringify(pageHtml)};`,
        };
      }
      return nextLoad(url, context);
    },
  });
}

export function createSqliteD1(schemaPath = "schema.sql") {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(schemaPath, "utf8"));
  const execStmt = (sql, args) => {
    const stmt = db.prepare(sql);
    if (/^\s*SELECT\b/i.test(sql)) {
      const results = stmt.all(...args);
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = stmt.run(...args);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes) },
    };
  };
  const DB = {
    prepare(sql) {
      const makeBound = (args) => ({
        _sql: sql,
        _args: args,
        async all() {
          return execStmt(sql, args);
        },
        async first() {
          return db.prepare(sql).get(...args) ?? null;
        },
        async run() {
          return execStmt(sql, args);
        },
      });
      return {
        bind: (...args) => makeBound(args),
        all: () => makeBound([]).all(),
        first: () => makeBound([]).first(),
        run: () => makeBound([]).run(),
      };
    },
    async batch(ops) {
      db.exec("BEGIN");
      try {
        const out = ops.map((op) => execStmt(op._sql, op._args));
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { db, DB };
}

export function createTestEnv(schemaPath = "schema.sql") {
  const { db, DB } = createSqliteD1(schemaPath);
  const callMcp = (body, scope = ["transactions:write"], clientId = "test") =>
    apiHandler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { DB },
      { auth: { scope, clientId } },
    );
  const callTool = (name, args, scope = ["transactions:write"]) =>
    callMcp(
      {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: args === undefined ? { name } : { name, arguments: args },
      },
      scope,
    );
  return { db, DB, callMcp, callTool };
}

export const sampleRow = (overrides = {}) => ({
  transaction_id: "demo",
  date: "2025-04-01",
  account: "Card",
  amount_cents: 3100,
  name: "Local shop",
  category: "Household",
  type: "regular",
  ...overrides,
});
