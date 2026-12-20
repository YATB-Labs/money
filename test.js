import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { apiHandler } from "./mcp.js";
import {
  effectiveEntries,
  normalizeTag,
  normalizeTags,
  validateSplitItems,
} from "./domain.js";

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
        source: 'export default "<!doctype html><title>Money</title>";',
      };
    }
    return nextLoad(url, context);
  },
});

const { createDefaultHandler } = await import("./worker.js");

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
  assert.equal((await callTool("list_tags", {}, [])).status, 403);
  assert.equal(
    (
      await callTool(
        "split_transaction",
        { transaction_id: "demo", unsplit: true },
        [],
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await callMcp(
        { id: 1, jsonrpc: "2.0", method: "tools/list" },
        ["offline_access"],
      )
    ).status,
    403,
  );

  // transactions:write tokens list and authorize all 5 tools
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
    "split_transaction",
    "list_tags",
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
    (await callTool("list_tags", {}, ["transactions:write"])).status,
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
  assert.equal(
    (
      await callTool(
        "split_transaction",
        {
          transaction_id: "demo",
          splits: [
            { amount_cents: 2000, category: "Groceries" },
            { amount_cents: 1100, category: "Household" },
          ],
        },
        ["transactions:write"],
      )
    ).status,
    200,
  );

  // transactions:read-only token lists and calls only list_transactions and list_tags
  const readListRes = await callMcp(
    { id: 2, jsonrpc: "2.0", method: "tools/list" },
    ["transactions:read"],
  );
  assert.equal(readListRes.status, 200);
  assert.deepEqual(
    (await readListRes.json()).result.tools.map((t) => t.name),
    ["list_transactions", "list_tags"],
  );

  const readCall = await callTool("list_transactions", {}, [
    "transactions:read",
  ]);
  assert.equal(readCall.status, 200);
  assert.equal((await readCall.json()).result.structuredContent.count, 1);

  const readTagsCall = await callTool("list_tags", {}, ["transactions:read"]);
  assert.equal(readTagsCall.status, 200);
  assert.deepEqual((await readTagsCall.json()).result.structuredContent, {
    tags: [],
    count: 0,
  });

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
  assert.equal(
    (
      await callTool(
        "split_transaction",
        { transaction_id: "demo", unsplit: true },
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

test("schema.sql is idempotent and preserves existing data on re-run", async () => {
  const { db, callTool } = createTestEnv();

  await callTool("submit_transactions", {
    transactions: [
      sampleRow({ transaction_id: "keep1", tags: ["Work Trip", "Q1"] }),
    ],
  });
  await callTool("split_transaction", {
    transaction_id: "keep1",
    splits: [
      { amount_cents: 2100, category: "Dining", tags: ["Meals"] },
      { amount_cents: 1000, category: "Transport" },
    ],
  });

  // Re-applying schema.sql must succeed without errors or data loss
  db.exec(readFileSync("schema.sql", "utf8"));

  const list = (await (await callTool("list_transactions", {})).json()).result
    .structuredContent;
  assert.equal(list.count, 1);
  assert.deepEqual(list.transactions[0].tags, ["q1", "work-trip"]);
  assert.equal(list.transactions[0].splits.length, 2);
  assert.deepEqual(list.transactions[0].splits[0].tags, ["meals"]);

  db.close();
});

test("tag normalization and domain validation enforce slug rules and exact split sums", () => {
  assert.equal(normalizeTag("  Work Trip_2026! "), "work-trip-2026");
  assert.equal(normalizeTag("---Hello///World---"), "hello-world");
  assert.equal(normalizeTag("a".repeat(64)), "a".repeat(64));
  assert.equal(normalizeTag("a".repeat(65)), null);
  assert.equal(normalizeTag(""), null);
  assert.equal(normalizeTag("   "), null);
  assert.equal(normalizeTag("!!!---___"), null);
  assert.equal(normalizeTag(123), null);

  assert.deepEqual(normalizeTags(["Work Trip", "work_trip", "Tax 2026"]), {
    ok: true,
    tags: ["tax-2026", "work-trip"],
  });
  assert.deepEqual(normalizeTags([]), { ok: true, tags: [] });
  assert.equal(normalizeTags("not-array").ok, false);
  assert.equal(normalizeTags(["valid", "!!!"]).ok, false);
  assert.equal(normalizeTags(["valid", 42]).ok, false);
  assert.equal(
    normalizeTags(Array.from({ length: 21 }, (_, i) => `t${i}`)).ok,
    false,
  );

  // Split sum validation
  const badSum = validateSplitItems(
    [
      { cents: 1000, category: "Food" },
      { cents: 1500, category: "Drinks" },
    ],
    3000,
    "regular",
  );
  assert.equal(badSum.ok, false);
  assert.equal(
    badSum.error,
    "Splits sum to 2500 cents, which does not match parent amount of 3000 cents.",
  );

  // Effective entries combine parent + split tags and fall back to parent name
  const entries = effectiveEntries({
    cents: 3000,
    category: "Shopping",
    kind: "regular",
    name: "Target",
    tags: ["work"],
    splits: [
      { cents: 2000, category: "Groceries", kind: "regular", name: "", tags: ["food", "work"] },
      { cents: 1000, category: "Office", kind: "regular", name: "Notebooks", tags: ["reimbursable"] },
    ],
  });
  assert.deepEqual(entries, [
    { cents: 2000, category: "Groceries", kind: "regular", name: "Target", tags: ["food", "work"] },
    { cents: 1000, category: "Office", kind: "regular", name: "Notebooks", tags: ["reimbursable", "work"] },
  ]);
});

test("submit_transactions validates input, stays idempotent, stores normalized tags, and does not mutate duplicates", async () => {
  const { db, callTool } = createTestEnv();

  for (const bad of [
    { amount_cents: 0.1 },
    { date: "2025-02-30" },
    { access_token: "fake" },
    { type: "unknown" },
    { name: "   " },
    { tags: "not-an-array" },
    { tags: ["   "] },
    { tags: ["a".repeat(65)] },
    { tags: Array.from({ length: 21 }, (_, i) => `tag-${i}`) },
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

  // Fresh batch with tags and an intra-batch duplicate attempting to change tags
  const r1 = await (
    await callTool("submit_transactions", {
      transactions: [
        sampleRow({
          transaction_id: "t1",
          amount_cents: 3100,
          tags: ["Work Trip!", "work_trip", "Q1"],
        }),
        sampleRow({ transaction_id: "t2", amount_cents: 1500 }),
        sampleRow({
          transaction_id: "t1",
          amount_cents: 9999,
          tags: ["should-not-apply"],
        }),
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

  // Re-submitting existing IDs does not overwrite original values OR tags
  const r2 = await (
    await callTool("submit_transactions", {
      transactions: [
        sampleRow({
          transaction_id: "t1",
          amount_cents: 1,
          category: "Changed",
          name: "Changed",
          tags: ["overwritten"],
        }),
        sampleRow({
          transaction_id: "t3",
          amount_cents: 400,
          tags: ["Personal"],
        }),
      ],
    })
  ).json();
  assert.deepEqual(r2.result.structuredContent, {
    submitted: 2,
    inserted: 1,
    duplicates: 1,
    duplicate_ids: ["t1"],
  });

  // Original t1 amount, category, and tags are untouched
  assert.equal(
    db.prepare("SELECT sum(cents) AS total FROM ledger").get().total,
    3100 + 1500 + 400,
  );
  const t1Row = db.prepare("SELECT * FROM ledger WHERE id='a:t1'").get();
  assert.equal(t1Row.cents, 3100);
  assert.equal(t1Row.category, "Household");
  assert.equal(t1Row.name, "Local shop");

  const t1Tags = db
    .prepare(
      "SELECT tag_slug FROM transaction_tags WHERE transaction_id='a:t1' ORDER BY tag_slug",
    )
    .all()
    .map((r) => r.tag_slug);
  assert.deepEqual(t1Tags, ["q1", "work-trip"]);

  const t3Tags = db
    .prepare(
      "SELECT tag_slug FROM transaction_tags WHERE transaction_id='a:t3' ORDER BY tag_slug",
    )
    .all()
    .map((r) => r.tag_slug);
  assert.deepEqual(t3Tags, ["personal"]);

  db.close();
});

test("list_transactions supports filters, tags/splits hydration, status model, pagination, and masks account numbers", async () => {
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
        tags: ["Work", "Daily"],
      }),
      sampleRow({
        transaction_id: "a2",
        date: "2026-01-12",
        account: "Visa 4111-1111-1111-4242",
        name: "Grocer",
        amount_cents: 4200,
        category: "Groceries",
        tags: ["Home"],
      }),
      sampleRow({
        transaction_id: "a3",
        date: "2026-01-12",
        account: "Card 1234",
        name: "Bookstore",
        amount_cents: 1900,
        category: "Shopping",
        tags: ["Work"],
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

  // Split a3 with split-level tags before leaving it in pending_review
  await callTool("split_transaction", {
    transaction_id: "a3",
    splits: [
      { amount_cents: 1200, category: "Books", name: "Tech book", tags: ["Learning"] },
      { amount_cents: 700, category: "Gifts", name: "Card", tags: ["Family"] },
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

  // Check redaction, owner override, tags, and splits hydration
  const byId = Object.fromEntries(
    all.transactions.map((t) => [t.transaction_id, t]),
  );
  assert.equal(byId.a1.account, "Checking ****9012");
  assert.deepEqual(byId.a1.tags, ["daily", "work"]);
  assert.deepEqual(byId.a1.splits, []);
  assert.equal(byId.a2.account, "Visa ****4242");
  assert.equal(byId.a2.category, "Food & Market");
  assert.equal(byId.a2.review_state, "accepted");
  assert.deepEqual(byId.a2.tags, ["home"]);
  assert.equal(byId.a3.account, "Card 1234");
  assert.equal(byId.a3.review_state, "pending_review");
  assert.deepEqual(byId.a3.tags, ["work"]);
  assert.deepEqual(byId.a3.splits, [
    {
      amount_cents: 1200,
      category: "Books",
      type: "regular",
      name: "Tech book",
      tags: ["learning"],
    },
    {
      amount_cents: 700,
      category: "Gifts",
      type: "regular",
      name: "Card",
      tags: ["family"],
    },
  ]);
  assert.equal(byId.a4.review_state, "ignored");
  assert.equal(byId.c000001.review_state, "accepted");
  assert.equal(byId.c000001.source, "copilot");
  assert.deepEqual(byId.c000001.tags, []);
  assert.deepEqual(byId.c000001.splits, []);
  assert.equal(byId.c000002.status, "pending");
  assert.equal("raw" in byId.c000001, false);

  // Tag filters: single tag, split-level tag, and multi-tag AND across parent+split tags
  const byFilter = async (args) =>
    (await (await callTool("list_transactions", args)).json()).result
      .structuredContent.transactions.map((t) => t.transaction_id);

  assert.deepEqual(await byFilter({ tag: "Work" }), ["a3", "a1"]);
  assert.deepEqual(await byFilter({ tag: "learning" }), ["a3"]);
  assert.deepEqual(await byFilter({ tags: ["work", "learning"] }), ["a3"]);
  assert.deepEqual(await byFilter({ tag: "work", tags: ["family"] }), ["a3"]);
  assert.deepEqual(await byFilter({ tags: ["work", "daily"] }), ["a1"]);
  assert.deepEqual(await byFilter({ tags: ["work", "home"] }), []);

  // Status filters
  const byStatus = (status) => byFilter({ status });
  assert.deepEqual(await byStatus("pending_review"), ["a3", "a1"]);
  assert.deepEqual(await byStatus("accepted"), ["c000002", "a2", "c000001"]);
  assert.deepEqual(await byStatus("ignored"), ["a4"]);
  assert.deepEqual(await byStatus("pending"), ["c000002"]);
  assert.deepEqual(await byStatus("posted"), ["a4", "a3", "a2", "a1", "c000001"]);

  // Date range + account filters
  assert.deepEqual(
    await byFilter({
      date_from: "2026-01-12",
      date_to: "2026-01-15",
      account: "Card 1234",
    }),
    ["a4", "a3"],
  );

  // transaction_ids filter (bare agent ID, prefixed agent ID, copilot ID, missing ID)
  assert.deepEqual(
    await byFilter({
      transaction_ids: ["a1", "a:a2", "c000001", "does-not-exist"],
    }),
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
    { tag: "   " },
    { tag: "!!!" },
    { tags: "work" },
    { tags: ["ok", "!!!"] },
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

test("update_transactions partially updates review-queue rows (including tags) and protects approved/ignored/imported rows", async () => {
  const { db, callTool } = createTestEnv();

  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "q1",
        name: "Old Coffee",
        category: "Uncategorized",
        type: "regular",
        amount_cents: 650,
        tags: ["initial"],
      }),
      sampleRow({
        transaction_id: "q2",
        name: "Paycheck",
        category: "Other",
        type: "regular",
        amount_cents: -250000,
      }),
      sampleRow({
        transaction_id: "q3",
        name: "Lunch",
        category: "Dining",
        type: "regular",
        amount_cents: 1400,
        tags: ["remove-me"],
      }),
      sampleRow({
        transaction_id: "approved1",
        name: "Rent",
        category: "Housing",
        type: "regular",
        amount_cents: 200000,
        tags: ["fixed"],
      }),
      sampleRow({
        transaction_id: "ignored1",
        name: "Test auth",
        category: "Other",
        type: "regular",
        amount_cents: 100,
        tags: ["temp"],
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
  // Seed copilot row with an existing tag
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
  db.prepare("INSERT OR IGNORE INTO tags(slug) VALUES(?)").run("tax");
  db.prepare(
    "INSERT OR IGNORE INTO transaction_tags(transaction_id, tag_slug) VALUES(?, ?)",
  ).run("c000001", "tax");

  // Validation errors
  for (const badUpdates of [
    [],
    [{ transaction_id: "q1" }], // no updatable field
    [{ transaction_id: "q1", amount_cents: 999 }], // immutable field
    [{ transaction_id: "q1", date: "2026-01-01" }], // immutable field
    [{ transaction_id: "q1", category: "   " }],
    [{ transaction_id: "q1", type: "wire" }],
    [{ transaction_id: "q1", tags: "not-array" }],
    [{ transaction_id: "q1", tags: ["!!!"] }],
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

  // Mixed batch: combined update, tags-only update, tags-clear update, plus protected & missing rows
  const res = await (
    await callTool("update_transactions", {
      updates: [
        {
          transaction_id: "q1",
          category: "Dining",
          name: "Blue Bottle",
          tags: ["Morning Coffee", "Work"],
        },
        { transaction_id: "a:q2", type: "income", category: "Salary" },
        { transaction_id: "q3", tags: [] },
        { transaction_id: "approved1", category: "Hacked", tags: ["hacked"] },
        { transaction_id: "ignored1", tags: ["hacked"] },
        { transaction_id: "c000001", tags: ["hacked"] },
        { transaction_id: "nonexistent", category: "Ghost" },
      ],
    })
  ).json();

  assert.deepEqual(res.result.structuredContent, {
    requested: 7,
    updated: 3,
    not_found: 1,
    skipped_approved: 3,
    updated_ids: ["q1", "a:q2", "q3"],
    not_found_ids: ["nonexistent"],
    skipped_approved_ids: ["approved1", "ignored1", "c000001"],
  });
  assert.match(
    res.result.content[0].text,
    /7 updates: 3 updated, 3 skipped \(already reviewed\), 1 not found/,
  );
  assert.deepEqual(
    JSON.parse(res.result.content[1].text),
    res.result.structuredContent,
  );

  // Tags-only update to set tags on q2
  const tagsOnlyRes = await (
    await callTool("update_transactions", {
      updates: [{ transaction_id: "q2", tags: ["Payroll 2025"] }],
    })
  ).json();
  assert.deepEqual(tagsOnlyRes.result.structuredContent.updated_ids, ["q2"]);

  // Verify partial updates & tags applied cleanly
  const tagsFor = (id) =>
    db
      .prepare(
        "SELECT tag_slug FROM transaction_tags WHERE transaction_id=? ORDER BY tag_slug",
      )
      .all(id)
      .map((r) => r.tag_slug);

  const q1 = db.prepare("SELECT * FROM ledger WHERE id='a:q1'").get();
  assert.equal(q1.category, "Dining");
  assert.equal(q1.name, "Blue Bottle");
  assert.equal(q1.kind, "regular");
  assert.equal(q1.cents, 650);
  assert.equal(JSON.parse(q1.raw).name, "Old Coffee");
  assert.deepEqual(tagsFor("a:q1"), ["morning-coffee", "work"]);

  const q2 = db.prepare("SELECT * FROM ledger WHERE id='a:q2'").get();
  assert.equal(q2.kind, "income");
  assert.equal(q2.category, "Salary");
  assert.equal(q2.name, "Paycheck");
  assert.deepEqual(tagsFor("a:q2"), ["payroll-2025"]);

  assert.deepEqual(tagsFor("a:q3"), []);

  // Verify owner-approved, ignored, and copilot rows and their tags were NOT modified
  assert.equal(
    db.prepare("SELECT category FROM ledger WHERE id='a:approved1'").get()
      .category,
    "Housing",
  );
  assert.equal(
    db.prepare("SELECT category FROM decisions WHERE id='a:approved1'").get()
      .category,
    "Owner Housing",
  );
  assert.deepEqual(tagsFor("a:approved1"), ["fixed"]);

  assert.equal(
    db.prepare("SELECT name FROM ledger WHERE id='a:ignored1'").get().name,
    "Test auth",
  );
  assert.deepEqual(tagsFor("a:ignored1"), ["temp"]);

  assert.equal(
    db.prepare("SELECT category FROM ledger WHERE id='c000001'").get().category,
    "OldCat",
  );
  assert.deepEqual(tagsFor("c000001"), ["tax"]);

  db.close();
});

test("split_transaction validates, replaces cleanly without orphan split_tags, unsplits, and protects reviewed rows", async () => {
  const { db, callTool } = createTestEnv();

  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "s1",
        amount_cents: 5000,
        name: "Superstore",
        category: "Shopping",
        type: "regular",
      }),
      sampleRow({
        transaction_id: "approved1",
        amount_cents: 4000,
      }),
      sampleRow({
        transaction_id: "ignored1",
        amount_cents: 2000,
      }),
    ],
  });
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:approved1",
    "accepted",
    "Household",
  );
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:ignored1",
    "ignored",
    "Household",
  );
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c000001",
    "2025-04-01",
    "Copilot",
    3000,
    "Card",
    "Shopping",
    "regular",
    "posted",
    "copilot",
    "{}",
  );

  // Validation errors
  const badSum = await (
    await callTool("split_transaction", {
      transaction_id: "s1",
      splits: [
        { amount_cents: 2000, category: "Groceries" },
        { amount_cents: 2500, category: "Home" },
      ],
    })
  ).json();
  assert.equal(badSum.error.code, -32602);
  assert.match(
    badSum.error.message,
    /4500 cents.*does not match parent amount of 5000 cents/,
  );

  for (const badArgs of [
    { transaction_id: "s1" },
    { transaction_id: "s1", splits: [{ amount_cents: 5000, category: "Only one" }] },
    {
      transaction_id: "s1",
      unsplit: true,
      splits: [
        { amount_cents: 2500, category: "A" },
        { amount_cents: 2500, category: "B" },
      ],
    },
    {
      transaction_id: "s1",
      splits: [
        { amount_cents: 2500, category: "A", extra: 1 },
        { amount_cents: 2500, category: "B" },
      ],
    },
    {
      transaction_id: "s1",
      splits: [
        { amount_cents: 2500, category: "A", type: "invalid" },
        { amount_cents: 2500, category: "B" },
      ],
    },
    {
      transaction_id: "s1",
      splits: [
        { amount_cents: 2500, category: "A", tags: ["!!!"] },
        { amount_cents: 2500, category: "B" },
      ],
    },
    { transaction_id: "s1", unsplit: "yes" },
  ]) {
    const err = await (await callTool("split_transaction", badArgs)).json();
    assert.equal(err.error.code, -32602, `Expected -32602 for ${JSON.stringify(badArgs)}`);
  }

  // Not found & protected rows
  const notFound = await (
    await callTool("split_transaction", {
      transaction_id: "missing",
      unsplit: true,
    })
  ).json();
  assert.equal(notFound.error.code, -32602);
  assert.equal(notFound.error.message, "Transaction not found");

  for (const blockedId of ["approved1", "ignored1", "c000001"]) {
    const blocked = await (
      await callTool("split_transaction", {
        transaction_id: blockedId,
        splits: [
          { amount_cents: 1000, category: "A" },
          { amount_cents: 1000, category: "B" },
        ],
      })
    ).json();
    assert.equal(blocked.error.code, -32602);
    assert.equal(
      blocked.error.message,
      "Cannot split a reviewed or imported transaction via MCP",
    );
  }

  // Valid initial 3-way split (with defaults for type/name and mixed split tags)
  const split1 = await (
    await callTool("split_transaction", {
      transaction_id: "s1",
      splits: [
        { amount_cents: 2500, category: "Groceries", tags: ["Food & Drink"] },
        {
          amount_cents: 1500,
          category: "Office",
          type: "regular",
          name: "Paper",
          tags: ["Work"],
        },
        {
          amount_cents: 1000,
          category: "Reimbursement",
          type: "internal transfer",
          name: "Split with friend",
          tags: ["Old Tag"],
        },
      ],
    })
  ).json();
  assert.deepEqual(split1.result.structuredContent, {
    transaction_id: "s1",
    unsplit: false,
    split_count: 3,
    amount_cents: 5000,
    splits: [
      {
        amount_cents: 2500,
        category: "Groceries",
        type: "regular",
        name: "",
        tags: ["food-drink"],
      },
      {
        amount_cents: 1500,
        category: "Office",
        type: "regular",
        name: "Paper",
        tags: ["work"],
      },
      {
        amount_cents: 1000,
        category: "Reimbursement",
        type: "internal transfer",
        name: "Split with friend",
        tags: ["old-tag"],
      },
    ],
  });

  // Replace with 2-way split with PRAGMA foreign_keys = OFF -> orphan split_tags for a:s1#2 must still be gone!
  db.exec("PRAGMA foreign_keys = OFF");
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 0);
  const split2 = await (
    await callTool("split_transaction", {
      transaction_id: "a:s1",
      splits: [
        { amount_cents: 6000, category: "Groceries", tags: ["Home"] },
        { amount_cents: -1000, category: "Discount", name: "Coupon" },
      ],
    })
  ).json();
  assert.equal(split2.result.structuredContent.split_count, 2);
  const remainingSplitTags = db
    .prepare("SELECT split_id, tag_slug FROM split_tags ORDER BY split_id, tag_slug")
    .all()
    .map((r) => ({ split_id: r.split_id, tag_slug: r.tag_slug }));
  assert.deepEqual(remainingSplitTags, [
    { split_id: "a:s1#0", tag_slug: "home" },
  ]);

  // Unsplit via splits: []
  const unsplit1 = await (
    await callTool("split_transaction", {
      transaction_id: "s1",
      splits: [],
    })
  ).json();
  assert.deepEqual(unsplit1.result.structuredContent, {
    transaction_id: "s1",
    unsplit: true,
    split_count: 0,
    amount_cents: 5000,
    splits: [],
  });
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM transaction_splits").get().n,
    0,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM split_tags").get().n, 0);

  // Re-split then unsplit via unsplit: true
  await callTool("split_transaction", {
    transaction_id: "s1",
    splits: [
      { amount_cents: 3000, category: "A", tags: ["temp"] },
      { amount_cents: 2000, category: "B" },
    ],
  });
  const unsplit2 = await (
    await callTool("split_transaction", {
      transaction_id: "s1",
      unsplit: true,
    })
  ).json();
  assert.equal(unsplit2.result.structuredContent.unsplit, true);
  assert.equal(unsplit2.result.structuredContent.split_count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM split_tags").get().n, 0);

  db.close();
});

test("list_tags aggregates distinct counts and split spend with zero double-counting and proper exclusions", async () => {
  const { db, callTool } = createTestEnv();

  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "tx-split",
        amount_cents: 10000,
        category: "Travel",
        type: "regular",
        tags: ["Work Trip"],
      }),
      sampleRow({
        transaction_id: "tx-plain",
        amount_cents: 2500,
        category: "Dining",
        type: "regular",
        tags: ["Work Trip", "Alpha"],
      }),
      sampleRow({
        transaction_id: "tx-income",
        amount_cents: -50000,
        category: "Bonus",
        type: "income",
        tags: ["Bonus"],
      }),
      sampleRow({
        transaction_id: "tx-ignored",
        amount_cents: 9999,
        category: "Other",
        type: "regular",
        tags: ["Ignored Tag", "Work Trip"],
      }),
    ],
  });

  // Split tx-split: parent has "work-trip", split 0 ALSO has "work-trip" + "meals",
  // split 1 is internal transfer (excluded from spend), split 2 is regular "hotel".
  await callTool("split_transaction", {
    transaction_id: "tx-split",
    splits: [
      {
        amount_cents: 4000,
        category: "Dining",
        type: "regular",
        tags: ["work-trip", "meals"],
      },
      {
        amount_cents: 3000,
        category: "Reimbursed",
        type: "internal transfer",
        tags: ["reimbursed"],
      },
      {
        amount_cents: 3000,
        category: "Lodging",
        type: "regular",
        tags: ["hotel"],
      },
    ],
  });

  // Mark tx-ignored as ignored
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:tx-ignored",
    "ignored",
    "Other",
  );

  // Add an excluded copilot transaction and a malformed-raw copilot transaction
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c-excluded",
    "2025-04-02",
    "Excluded item",
    8888,
    "Card",
    "Other",
    "regular",
    "posted",
    "copilot",
    JSON.stringify({ excluded: "true" }),
  );
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c-malformed",
    "2025-04-03",
    "Legacy row",
    2500,
    "Card",
    "Shopping",
    "regular",
    "posted",
    "copilot",
    "{not-valid-json",
  );
  db.prepare("INSERT OR IGNORE INTO tags(slug) VALUES(?),(?)").run(
    "excluded-only",
    "beta",
  );
  db.prepare(
    "INSERT INTO transaction_tags(transaction_id, tag_slug) VALUES(?,?),(?,?)",
  ).run("c-excluded", "excluded-only", "c-malformed", "beta");

  // Extra args rejected
  assert.equal(
    (await (await callTool("list_tags", { unexpected: true })).json()).error
      .code,
    -32602,
  );

  // Read-only scope works and verifies exact counts, totals, and sort order
  const res = await (
    await callTool("list_tags", undefined, ["transactions:read"])
  ).json();

  // Expected:
  // work-trip: tx-split (4000 + 3000 regular splits = 7000; NOT 10000 and NOT double-counted) + tx-plain (2500) = 9500, count 2
  // meals: tx-split split 0 = 4000, count 1
  // hotel: tx-split split 2 = 3000, count 1
  // alpha: tx-plain = 2500, count 1 (ties with beta -> sorted ASC: alpha before beta)
  // beta: c-malformed = 2500, count 1
  // bonus: tx-income = 0 spend (income), count 1 (ties with reimbursed -> bonus before reimbursed)
  // reimbursed: tx-split split 1 = 0 spend (internal transfer), count 1
  // ignored-tag & excluded-only: omitted!
  assert.deepEqual(res.result.structuredContent, {
    tags: [
      { tag: "work-trip", transaction_count: 2, total_spend_cents: 9500 },
      { tag: "meals", transaction_count: 1, total_spend_cents: 4000 },
      { tag: "hotel", transaction_count: 1, total_spend_cents: 3000 },
      { tag: "alpha", transaction_count: 1, total_spend_cents: 2500 },
      { tag: "beta", transaction_count: 1, total_spend_cents: 2500 },
      { tag: "bonus", transaction_count: 1, total_spend_cents: 0 },
      { tag: "reimbursed", transaction_count: 1, total_spend_cents: 0 },
    ],
    count: 7,
  });

  // Clearing tags removes unused tags from list_tags output
  await callTool("update_transactions", {
    updates: [{ transaction_id: "tx-income", tags: [] }],
  });
  const afterClear = (await (await callTool("list_tags", {})).json()).result
    .structuredContent;
  assert.ok(!afterClear.tags.some((t) => t.tag === "bonus"));

  db.close();
});

test("worker HTTP API hydrates /data, handles POST /splits and POST /tags across all row states, and updates OAuth consent copy", async () => {
  const { db, DB, callTool } = createTestEnv();

  const ORIGIN = "https://money.example.com";
  const OWNER_EMAIL = "owner@example.com";
  let signedInEmail = OWNER_EMAIL;
  let revokedGrantId = null;
  let requestedConsentScope = ["transactions:write"];

  const handler = createDefaultHandler({
    getAuth: () => ({
      api: {
        getSession: async () =>
          signedInEmail ? { user: { email: signedInEmail } } : null,
      },
    }),
  });

  const env = {
    DB,
    ORIGIN,
    OWNER_EMAIL,
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({
        clientId: "demo-client",
        redirectUri: "https://client.example.com/cb",
        codeChallenge: "abc",
        codeChallengeMethod: "S256",
        scope: requestedConsentScope,
      }),
      revokeGrant: async (id) => {
        revokedGrantId = id;
      },
    },
  };

  const req = (path, { method = "GET", body, origin = ORIGIN } = {}) =>
    handler.fetch(
      new Request(ORIGIN + path, {
        method,
        headers: {
          ...(origin ? { Origin: origin } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: typeof body === "string" ? body : body !== undefined ? JSON.stringify(body) : undefined,
      }),
      env,
    );

  // Seed one review-queue row, one accepted row, and one copilot row
  await callTool("submit_transactions", {
    transactions: [
      sampleRow({
        transaction_id: "rev1",
        amount_cents: 3000,
        tags: ["Initial"],
      }),
      sampleRow({
        transaction_id: "acc1",
        amount_cents: 4000,
      }),
    ],
  });
  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:acc1",
    "accepted",
    "Household",
  );
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c100",
    "2025-04-02",
    "Target",
    6000,
    "Card",
    "Shopping",
    "regular",
    "posted",
    "copilot",
    "{}",
  );

  // Owner can split review-queue, accepted, AND copilot transactions
  const splitCopilot = await req("/splits", {
    method: "POST",
    body: {
      id: "c100",
      splits: [
        { cents: 4000, category: "Groceries", tags: ["Food"] },
        { cents: 2000, category: "Home", kind: "regular", name: "Soap", tags: ["Old"] },
      ],
    },
  });
  assert.equal(splitCopilot.status, 200);
  const splitCopilotJson = await splitCopilot.json();
  assert.deepEqual(splitCopilotJson, {
    ok: true,
    splits: [
      {
        id: "c100#0",
        position: 0,
        cents: 4000,
        category: "Groceries",
        kind: "regular",
        name: "",
        tags: ["food"],
      },
      {
        id: "c100#1",
        position: 1,
        cents: 2000,
        category: "Home",
        kind: "regular",
        name: "Soap",
        tags: ["old"],
      },
    ],
  });

  // Owner can split an accepted transaction too
  const splitAccepted = await req("/splits", {
    method: "POST",
    body: {
      id: "a:acc1",
      splits: [
        { cents: 2500, category: "Dining" },
        { cents: 1500, category: "Coffee" },
      ],
    },
  });
  assert.equal(splitAccepted.status, 200);

  // Owner can add/replace/clear tags via POST /tags
  const tagRes = await req("/tags", {
    method: "POST",
    body: { id: "c100", tags: ["Weekend Run", "weekend_run", "Home"] },
  });
  assert.equal(tagRes.status, 200);
  assert.deepEqual(await tagRes.json(), {
    ok: true,
    tags: ["home", "weekend-run"],
  });

  // GET /data hydrates tags and splits identically to saved shape
  const dataRes = await req("/data?after=0");
  assert.equal(dataRes.status, 200);
  const rows = await dataRes.json();
  assert.equal(rows.length, 3);
  const c100 = rows.find((r) => r.id === "c100");
  assert.deepEqual(c100.tags, ["home", "weekend-run"]);
  assert.deepEqual(c100.splits, splitCopilotJson.splits);
  assert.deepEqual(
    rows.find((r) => r.id === "a:rev1").tags,
    ["initial"],
  );

  // GET /data with after beyond max rowid returns empty array cleanly
  const emptyData = await (await req("/data?after=9999")).json();
  assert.deepEqual(emptyData, []);

  // Edit c100 splits with foreign_keys OFF -> removes orphan split_tags, then unsplit via unsplit: true and splits: []
  db.exec("PRAGMA foreign_keys = OFF");
  const editRes = await req("/splits", {
    method: "POST",
    body: {
      id: "c100",
      splits: [
        { cents: 3000, category: "A" },
        { cents: 3000, category: "B", tags: ["Fresh"] },
      ],
    },
  });
  assert.equal(editRes.status, 200);
  assert.deepEqual(
    db
      .prepare("SELECT split_id, tag_slug FROM split_tags WHERE split_id LIKE 'c100#%'")
      .all()
      .map((r) => ({ split_id: r.split_id, tag_slug: r.tag_slug })),
    [{ split_id: "c100#1", tag_slug: "fresh" }],
  );

  const unsplitRes = await req("/splits", {
    method: "POST",
    body: { id: "c100", unsplit: true },
  });
  assert.equal(unsplitRes.status, 200);
  assert.deepEqual(await unsplitRes.json(), { ok: true, splits: [] });

  const unsplitEmptyArr = await req("/splits", {
    method: "POST",
    body: { id: "a:acc1", splits: [] },
  });
  assert.equal(unsplitEmptyArr.status, 200);
  assert.deepEqual(await unsplitEmptyArr.json(), { ok: true, splits: [] });

  // Clear tags via POST /tags
  const clearTags = await req("/tags", {
    method: "POST",
    body: { id: "c100", tags: [] },
  });
  assert.equal(clearTags.status, 200);
  assert.deepEqual(await clearTags.json(), { ok: true, tags: [] });

  // 400 validation errors on /splits and /tags
  for (const [path, body] of [
    ["/splits", "{invalid json"],
    ["/splits", { id: 123, splits: [] }],
    ["/splits", { id: "missing", splits: [] }],
    [
      "/splits",
      {
        id: "c100",
        unsplit: true,
        splits: [
          { cents: 3000, category: "A" },
          { cents: 3000, category: "B" },
        ],
      },
    ],
    [
      "/splits",
      {
        id: "c100",
        splits: [
          { cents: 1000, category: "A" },
          { cents: 1000, category: "B" },
        ],
      },
    ],
    ["/tags", "{invalid json"],
    ["/tags", { id: "missing", tags: ["ok"] }],
    ["/tags", { id: "c100", tags: ["!!!"] }],
  ]) {
    const errRes = await req(path, { method: "POST", body });
    assert.equal(errRes.status, 400, `Expected 400 for ${path} ${JSON.stringify(body)}`);
    const errJson = await errRes.json();
    assert.equal(typeof errJson.error, "string");
    assert.ok(errJson.error.length > 0);
  }

  // Existing POST /budget, /review, /revoke still work
  assert.equal(
    (
      await req("/budget", {
        method: "POST",
        body: { category: "Dining", cents: 50000 },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await req("/review", {
        method: "POST",
        body: { id: "a:rev1", state: "accepted", category: "Household" },
      })
    ).status,
    200,
  );
  assert.equal(
    (await req("/revoke", { method: "POST", body: { id: "grant-1" } })).status,
    200,
  );
  assert.equal(revokedGrantId, "grant-1");

  // OAuth consent copy checks (write and read-only)
  requestedConsentScope = ["transactions:write"];
  const writeConsent = await (await req("/authorize")).text();
  assert.match(writeConsent, /tags/);
  assert.match(writeConsent, /splitting/);
  assert.match(
    writeConsent,
    /Owner-approved edits stay protected and there is no bank access\./,
  );

  requestedConsentScope = ["transactions:read"];
  const readConsent = await (await req("/authorize")).text();
  assert.match(readConsent, /transactions and tags/);
  assert.match(readConsent, /No writes or bank access\./);

  // Cross-origin and unauthenticated POSTs return 403
  assert.equal(
    (
      await req("/splits", {
        method: "POST",
        origin: "https://evil.example.com",
        body: { id: "c100", unsplit: true },
      })
    ).status,
    403,
  );
  signedInEmail = null;
  assert.equal(
    (
      await req("/tags", {
        method: "POST",
        body: { id: "c100", tags: ["nope"] },
      })
    ).status,
    403,
  );

  db.close();
});

test("end-to-end Streamable HTTP MCP JSON-RPC session flow", async () => {
  const { db, callMcp } = createTestEnv();

  // 1. initialize
  const initRes = await callMcp({
    id: 1,
    jsonrpc: "2.0",
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json();
  assert.equal(initBody.result.protocolVersion, "2025-11-25");

  // 2. notifications/initialized (no id -> 202)
  const notifRes = await callMcp({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notifRes.status, 202);

  // 3. tools/list
  const listToolsRes = await (
    await callMcp({ id: 2, jsonrpc: "2.0", method: "tools/list" })
  ).json();
  assert.deepEqual(
    listToolsRes.result.tools.map((t) => t.name),
    [
      "submit_transactions",
      "list_transactions",
      "update_transactions",
      "split_transaction",
      "list_tags",
    ],
  );

  // 4. submit_transactions with tags
  const submitRes = await (
    await callMcp({
      id: 3,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "submit_transactions",
        arguments: {
          transactions: [
            sampleRow({
              transaction_id: "e2e-1",
              amount_cents: 8000,
              name: "Costco",
              category: "Shopping",
              tags: ["Warehouse Run"],
            }),
          ],
        },
      },
    })
  ).json();
  assert.equal(submitRes.result.structuredContent.inserted, 1);

  // 5. split_transaction
  const splitRes = await (
    await callMcp({
      id: 4,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "split_transaction",
        arguments: {
          transaction_id: "e2e-1",
          splits: [
            { amount_cents: 5500, category: "Groceries", tags: ["Pantry"] },
            { amount_cents: 2500, category: "Household", tags: ["Supplies"] },
          ],
        },
      },
    })
  ).json();
  assert.equal(splitRes.result.structuredContent.split_count, 2);

  // 6. list_transactions filtered by tag (matches split-level tag)
  const listRes = await (
    await callMcp({
      id: 5,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "list_transactions",
        arguments: { tags: ["warehouse-run", "pantry"] },
      },
    })
  ).json();
  assert.equal(listRes.result.structuredContent.count, 1);
  assert.equal(
    listRes.result.structuredContent.transactions[0].transaction_id,
    "e2e-1",
  );
  assert.equal(
    listRes.result.structuredContent.transactions[0].splits.length,
    2,
  );

  // 7. list_tags (parent tag sums split regular amounts = 8000, split tags = 5500 and 2500)
  const tagsBefore = await (
    await callMcp({
      id: 6,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "list_tags", arguments: {} },
    })
  ).json();
  assert.deepEqual(tagsBefore.result.structuredContent.tags, [
    { tag: "warehouse-run", transaction_count: 1, total_spend_cents: 8000 },
    { tag: "pantry", transaction_count: 1, total_spend_cents: 5500 },
    { tag: "supplies", transaction_count: 1, total_spend_cents: 2500 },
  ]);

  // 8. split_transaction unsplit
  const unsplitRes = await (
    await callMcp({
      id: 7,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "split_transaction",
        arguments: { transaction_id: "e2e-1", unsplit: true },
      },
    })
  ).json();
  assert.equal(unsplitRes.result.structuredContent.unsplit, true);

  // 9. list_tags after unsplit -> split tags gone, parent tag remains with full 8000
  const tagsAfter = await (
    await callMcp({
      id: 8,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "list_tags", arguments: {} },
    })
  ).json();
  assert.deepEqual(tagsAfter.result.structuredContent.tags, [
    { tag: "warehouse-run", transaction_count: 1, total_spend_cents: 8000 },
  ]);

  db.close();
});
