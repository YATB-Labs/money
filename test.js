import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { apiHandler } from "./mcp.js";
test("scope, input validation and idempotent writes", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("schema.sql", "utf8"));
  const DB = {
    prepare: (sql) => ({
      bind:
        (...a) =>
        () =>
          db.prepare(sql).run(...a),
    }),
    batch: (ops) => ops.map((f) => f()),
  };
  const row = {
    transaction_id: "demo",
    date: "2025-04-01",
    account: "Card",
    amount_cents: 3100,
    name: "Local shop",
    category: "Household",
    type: "regular",
  };
  const run = (x, scope = ["transactions:write"]) =>
    apiHandler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            name: "submit_transactions",
            arguments: { transactions: [x] },
          },
        }),
      }),
      { DB },
      { auth: { scope, clientId: "test" } },
    );
  assert.equal((await run(row, [])).status, 403);
  for (const bad of [
    { amount_cents: 0.1 },
    { date: "2025-02-30" },
    { access_token: "fake" },
    { type: "unknown" },
  ])
    assert.equal(
      (await (await run({ ...row, ...bad })).json()).error.code,
      -32602,
    );
  await run(row);
  await run({ ...row, amount_cents: 1 });
  assert.equal(
    db.prepare("select sum(cents) total from ledger").get().total,
    3100,
  );
  db.close();
});
