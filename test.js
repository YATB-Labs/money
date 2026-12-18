import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { apiHandler } from "./mcp.js";

function createTestEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("schema.sql", "utf8"));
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

const sampleRow = (overrides = {}) => ({
  transaction_id: "demo",
  date: "2025-04-01",
  account: "Card",
  amount_cents: 3100,
  name: "Local shop",
  category: "Household",
  type: "regular",
  ...overrides,
});

test("OAuth scopes authorize write, read-only, and deny missing scopes", async () => {
  const { db, callMcp, callTool } = createTestEnv();

  // No recognized scope -> 403
  assert.equal(
    (await callTool("submit_transactions", { transactions: [sampleRow()] }, []))
      .status,
    403,
  );
  assert.equal((await callTool("list_transactions", {}, [])).status, 403);
  assert.equal(
    (
      await callMcp(
        { id: 1, jsonrpc: "2.0", method: "tools/list" },
        ["offline_access"],
      )
    ).status,
    403,
  );

  // Existing transactions:write tokens list and authorize all 3 tools
  const writeListRes = await callMcp(
    { id: 1, jsonrpc: "2.0", method: "tools/list" },
    ["transactions:write"],
  );
  assert.equal(writeListRes.status, 200);
  const writeTools = (await writeListRes.json()).result.tools.map((t) => t.name);
  assert.deepEqual(writeTools, [
    "submit_transactions",
    "list_transactions",
    "update_transactions",
  ]);

  assert.equal(
    (
      await callTool("submit_transactions", { transactions: [sampleRow()] }, [
        "transactions:write",
      ])
    ).status,
    200,
  );
  assert.equal(
    (await callTool("list_transactions", {}, ["transactions:write"])).status,
    200,
  );
  assert.equal(
    (
      await callTool(
        "update_transactions",
        { updates: [{ transaction_id: "demo", category: "Groceries" }] },
        ["transactions:write"],
      )
    ).status,
    200,
  );

  // transactions:read-only token lists and calls only list_transactions
  const readListRes = await callMcp(
    { id: 2, jsonrpc: "2.0", method: "tools/list" },
    ["transactions:read"],
  );
  assert.equal(readListRes.status, 200);
  assert.deepEqual(
    (await readListRes.json()).result.tools.map((t) => t.name),
    ["list_transactions"],
  );

  const readCall = await callTool("list_transactions", {}, [
    "transactions:read",
  ]);
  assert.equal(readCall.status, 200);
  assert.equal((await readCall.json()).result.structuredContent.count, 1);

  assert.equal(
    (
      await callTool("submit_transactions", { transactions: [sampleRow()] }, [
        "transactions:read",
      ])
    ).status,
    403,
  );
  assert.equal(
    (
      await callTool(
        "update_transactions",
        { updates: [{ transaction_id: "demo", category: "Dining" }] },
        ["transactions:read"],
      )
    ).status,
    403,
  );

  // Unknown tool returns -32602
  const unknownRes = await callTool("delete_everything", {}, [
    "transactions:write",
  ]);
  assert.equal((await unknownRes.json()).error.code, -32602);

  db.close();
});

test("submit_transactions validates input, stays idempotent, and returns per-batch dedup counts", async () => {
  const { db, callTool } = createTestEnv();

  for (const bad of [
    { amount_cents: 0.1 },
    { date: "2025-02-30" },
    { access_token: "fake" },
    { type: "unknown" },
    { name: "   " },
  ]) {
    const res = await callTool("submit_transactions", {
      transactions: [sampleRow(bad)],
    });
    assert.equal((await res.json()).error.code, -32602);
  }

  // Empty batch and >50 batch rejected
  assert.equal(
    (await (await callTool("submit_transactions", { transactions: [] })).json())
      .error.code,
    -32602,
  );
  assert.equal(
    (
      await (
        await callTool("submit_transactions", {
          transactions: Array.from({ length: 51 }, (_, i) =>
            sampleRow({ transaction_id: `tx-${i}` }),
          ),
        })
      ).json()
    ).error.code,
    -32602,
  );

  // Fresh batch with an intra-batch duplicate
  const r1 = await (
    await callTool("submit_transactions", {
      transactions: [
        sampleRow({ transaction_id: "t1", amount_cents: 3100 }),
        sampleRow({ transaction_id: "t2", amount_cents: 1500 }),
        sampleRow({ transaction_id: "t1", amount_cents: 9999 }),
      ],
    })
  ).json();
  assert.deepEqual(r1.result.structuredContent, {
    submitted: 3,
    inserted: 2,
    duplicates: 1,
    duplicate_ids: ["t1"],
  });
  assert.match(
    r1.result.content[0].text,
    /3 transactions: 2 inserted for owner review, 1 duplicate skipped/,
  );
  assert.deepEqual(
    JSON.parse(r1.result.content[1].text),
    r1.result.structuredContent,
  );

  // Re-submitting existing IDs does not overwrite original values
  const r2 = await (
    await callTool("submit_transactions", {
      transactions: [
        sampleRow({
          transaction_id: "t1",
          amount_cents: 1,
          category: "Changed",
          name: "Changed",
        }),
        sampleRow({ transaction_id: "t3", amount_cents: 400 }),
      ],
    })
  ).json();
  assert.deepEqual(r2.result.structuredContent, {
    submitted: 2,
    inserted: 1,
    duplicates: 1,
    duplicate_ids: ["t1"],
  });

  // Original t1 amount and category are untouched
  assert.equal(
    db.prepare("SELECT sum(cents) AS total FROM ledger").get().total,
    3100 + 1500 + 400,
  );
  const t1Row = db.prepare("SELECT * FROM ledger WHERE id='a:t1'").get();
  assert.equal(t1Row.cents, 3100);
  assert.equal(t1Row.category, "Household");
  assert.equal(t1Row.name, "Local shop");

  db.close();
});

test("list_transactions supports filters, status model, pagination, and masks account numbers", async () => {
  const { db, callTool } = createTestEnv();

  // Seed agent rows via submit_transactions
  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "a1",
        date: "2026-01-10",
        account: "Checking 123456789012",
        name: "Coffee",
        amount_cents: 550,
        category: "Dining",
      }),
      sampleRow({
        transaction_id: "a2",
        date: "2026-01-12",
        account: "Visa 4111-1111-1111-4242",
        name: "Grocer",
        amount_cents: 4200,
        category: "Groceries",
      }),
      sampleRow({
        transaction_id: "a3",
        date: "2026-01-12",
        account: "Card 1234",
        name: "Bookstore",
        amount_cents: 1900,
        category: "Shopping",
      }),
      sampleRow({
        transaction_id: "a4",
        date: "2026-01-15",
        account: "Card 1234",
        name: "Duplicate charge",
        amount_cents: 1900,
        category: "Shopping",
      }),
    ],
  });

  // Owner accepts a2 with a category override, and ignores a4
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:a2",
    "accepted",
    "Food & Market",
  );
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:a4",
    "ignored",
    "Shopping",
  );

  // Seed copilot posted and pending rows (including sensitive field inside raw)
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c000001",
    "2026-01-05",
    "Paycheck",
    -300000,
    "Checking 9876",
    "Salary",
    "income",
    "posted",
    "copilot",
    JSON.stringify({ secret_token: "never-expose", account_number: "999988887777" }),
  );
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c000002",
    "2026-01-16",
    "Pending hotel",
    15000,
    "Card 1234",
    "Travel",
    "regular",
    "pending",
    "copilot",
    JSON.stringify({ access_token: "super-secret" }),
  );

  // Default call (omitted arguments) returns all 6 rows newest first, no raw/secrets
  const allRes = await (await callTool("list_transactions", undefined)).json();
  const all = allRes.result.structuredContent;
  assert.equal(all.count, 6);
  assert.equal(all.has_more, false);
  assert.equal(all.next_cursor, null);
  assert.deepEqual(
    all.transactions.map((t) => t.transaction_id),
    ["c000002", "a4", "a3", "a2", "a1", "c000001"],
  );
  const serialized = JSON.stringify(allRes.result);
  assert.ok(!serialized.includes("never-expose"));
  assert.ok(!serialized.includes("super-secret"));
  assert.ok(!serialized.includes("123456789012"));
  assert.ok(!serialized.includes("4111-1111-1111-4242"));

  // Check redaction vs 4-digit mask preservation and owner category override
  const byId = Object.fromEntries(
    all.transactions.map((t) => [t.transaction_id, t]),
  );
  assert.equal(byId.a1.account, "Checking ****9012");
  assert.equal(byId.a2.account, "Visa ****4242");
  assert.equal(byId.a2.category, "Food & Market");
  assert.equal(byId.a2.review_state, "accepted");
  assert.equal(byId.a3.account, "Card 1234");
  assert.equal(byId.a3.review_state, "pending_review");
  assert.equal(byId.a4.review_state, "ignored");
  assert.equal(byId.c000001.review_state, "accepted");
  assert.equal(byId.c000001.source, "copilot");
  assert.equal(byId.c000002.status, "pending");
  assert.equal("raw" in byId.c000001, false);

  // Status filters
  const byStatus = async (status) =>
    (await (await callTool("list_transactions", { status })).json()).result
      .structuredContent.transactions.map((t) => t.transaction_id);

  assert.deepEqual(await byStatus("pending_review"), ["a3", "a1"]);
  assert.deepEqual(await byStatus("accepted"), ["c000002", "a2", "c000001"]);
  assert.deepEqual(await byStatus("ignored"), ["a4"]);
  assert.deepEqual(await byStatus("pending"), ["c000002"]);
  assert.deepEqual(await byStatus("posted"), ["a4", "a3", "a2", "a1", "c000001"]);

  // Date range + account filters
  const dateAccount = (
    await (
      await callTool("list_transactions", {
        date_from: "2026-01-12",
        date_to: "2026-01-15",
        account: "Card 1234",
      })
    ).json()
  ).result.structuredContent;
  assert.deepEqual(
    dateAccount.transactions.map((t) => t.transaction_id),
    ["a4", "a3"],
  );

  // transaction_ids filter (bare agent ID, prefixed agent ID, copilot ID, missing ID)
  const idLookup = (
    await (
      await callTool("list_transactions", {
        transaction_ids: ["a1", "a:a2", "c000001", "does-not-exist"],
      })
    ).json()
  ).result.structuredContent;
  assert.deepEqual(
    idLookup.transactions.map((t) => t.transaction_id),
    ["a2", "a1", "c000001"],
  );

  // Cursor pagination across all 6 rows (page size 2, splitting same-day rows a3 & a2!)
  const seen = [];
  let cursor;
  let pages = 0;
  while (true) {
    pages++;
    const args = cursor ? { limit: 2, cursor } : { limit: 2 };
    const page = (await (await callTool("list_transactions", args)).json())
      .result.structuredContent;
    seen.push(...page.transactions.map((t) => t.transaction_id));
    if (!page.has_more) {
      assert.equal(page.next_cursor, null);
      break;
    }
    assert.ok(typeof page.next_cursor === "string" && page.next_cursor.length > 0);
    cursor = page.next_cursor;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, ["c000002", "a4", "a3", "a2", "a1", "c000001"]);

  // Validation errors
  for (const badArgs of [
    { date_from: "2025-02-30" },
    { date_to: "bad" },
    { date_from: "2026-02-01", date_to: "2026-01-01" },
    { status: "approved" },
    { limit: 0 },
    { limit: 201 },
    { limit: 1.5 },
    { cursor: "not-a-valid-cursor!!!" },
    { cursor: btoa("2025-02-30:1") },
    { transaction_ids: [] },
    { transaction_ids: ["   "] },
    { unknown_key: true },
  ]) {
    const err = await (await callTool("list_transactions", badArgs)).json();
    assert.equal(err.error.code, -32602, `Expected -32602 for ${JSON.stringify(badArgs)}`);
  }

  db.close();
});

test("update_transactions partially updates review-queue rows and protects approved/ignored/imported rows", async () => {
  const { db, callTool } = createTestEnv();

  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "q1",
        name: "Old Coffee",
        category: "Uncategorized",
        type: "regular",
        amount_cents: 650,
      }),
      sampleRow({
        transaction_id: "q2",
        name: "Paycheck",
        category: "Other",
        type: "regular",
        amount_cents: -250000,
      }),
      sampleRow({
        transaction_id: "approved1",
        name: "Rent",
        category: "Housing",
        type: "regular",
        amount_cents: 200000,
      }),
      sampleRow({
        transaction_id: "ignored1",
        name: "Test auth",
        category: "Other",
        type: "regular",
        amount_cents: 100,
      }),
    ],
  });

  // Owner accepts approved1 and ignores ignored1
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:approved1",
    "accepted",
    "Owner Housing",
  );
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:ignored1",
    "ignored",
    "Other",
  );
  // Seed copilot row
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c000001",
    "2025-04-01",
    "Historical",
    1200,
    "Card",
    "OldCat",
    "regular",
    "posted",
    "copilot",
    "{}",
  );

  // Validation errors
  for (const badUpdates of [
    [],
    [{ transaction_id: "q1" }], // no updatable field
    [{ transaction_id: "q1", amount_cents: 999 }], // immutable field
    [{ transaction_id: "q1", date: "2026-01-01" }], // immutable field
    [{ transaction_id: "q1", category: "   " }],
    [{ transaction_id: "q1", type: "wire" }],
    [{ transaction_id: "", name: "New" }],
    Array.from({ length: 51 }, (_, i) => ({
      transaction_id: `q${i}`,
      category: "Food",
    })),
  ]) {
    const err = await (
      await callTool("update_transactions", { updates: badUpdates })
    ).json();
    assert.equal(err.error.code, -32602);
  }

  // Mixed batch: 2 in review queue, 1 accepted, 1 ignored, 1 copilot, 1 missing
  const res = await (
    await callTool("update_transactions", {
      updates: [
        { transaction_id: "q1", category: "Dining", name: "Blue Bottle" },
        { transaction_id: "a:q2", type: "income", category: "Salary" },
        { transaction_id: "approved1", category: "Hacked" },
        { transaction_id: "ignored1", name: "Hacked" },
        { transaction_id: "c000001", category: "Hacked" },
        { transaction_id: "nonexistent", category: "Ghost" },
      ],
    })
  ).json();

  assert.deepEqual(res.result.structuredContent, {
    requested: 6,
    updated: 2,
    not_found: 1,
    skipped_approved: 3,
    updated_ids: ["q1", "a:q2"],
    not_found_ids: ["nonexistent"],
    skipped_approved_ids: ["approved1", "ignored1", "c000001"],
  });
  assert.match(
    res.result.content[0].text,
    /6 updates: 2 updated, 3 skipped \(already reviewed\), 1 not found/,
  );
  assert.deepEqual(
    JSON.parse(res.result.content[1].text),
    res.result.structuredContent,
  );

  // Verify partial updates applied cleanly while preserving untouched fields and raw
  const q1 = db.prepare("SELECT * FROM ledger WHERE id='a:q1'").get();
  assert.equal(q1.category, "Dining");
  assert.equal(q1.name, "Blue Bottle");
  assert.equal(q1.kind, "regular");
  assert.equal(q1.cents, 650);
  assert.equal(JSON.parse(q1.raw).name, "Old Coffee");

  const q2 = db.prepare("SELECT * FROM ledger WHERE id='a:q2'").get();
  assert.equal(q2.kind, "income");
  assert.equal(q2.category, "Salary");
  assert.equal(q2.name, "Paycheck");

  // Verify owner-approved, ignored, and copilot rows were NOT modified
  const approved = db
    .prepare("SELECT * FROM ledger WHERE id='a:approved1'")
    .get();
  assert.equal(approved.category, "Housing");
  const decision = db
    .prepare("SELECT * FROM decisions WHERE id='a:approved1'")
    .get();
  assert.equal(decision.category, "Owner Housing");

  const ignored = db
    .prepare("SELECT * FROM ledger WHERE id='a:ignored1'")
    .get();
  assert.equal(ignored.name, "Test auth");

  const copilot = db
    .prepare("SELECT * FROM ledger WHERE id='c000001'")
    .get();
  assert.equal(copilot.category, "OldCat");

  db.close();
});
