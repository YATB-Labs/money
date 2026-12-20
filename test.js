import test from "node:test";
import assert from "node:assert/strict";
import { createTestEnv, sampleRow } from "./sqlite-env.js";

test("OAuth scopes authorize write, read-only, and deny missing scopes", async () => {
  const { db, callMcp, callTool } = createTestEnv();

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

  const unknownRes = await callTool("delete_everything", {}, [
    "transactions:write",
  ]);
  assert.equal((await unknownRes.json()).error.code, -32602);

  db.close();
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

  await callTool("split_transaction", {
    transaction_id: "a3",
    splits: [
      { amount_cents: 1200, category: "Books", name: "Tech book", tags: ["Learning"] },
      { amount_cents: 700, category: "Gifts", name: "Card", tags: ["Family"] },
    ],
  });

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

  const byFilter = async (args) =>
    (await (await callTool("list_transactions", args)).json()).result
      .structuredContent.transactions.map((t) => t.transaction_id);

  assert.deepEqual(await byFilter({ tag: "Work" }), ["a3", "a1"]);
  assert.deepEqual(await byFilter({ tag: "learning" }), ["a3"]);
  assert.deepEqual(await byFilter({ tags: ["work", "learning"] }), ["a3"]);
  assert.deepEqual(await byFilter({ tag: "work", tags: ["family"] }), ["a3"]);
  assert.deepEqual(await byFilter({ tags: ["work", "daily"] }), ["a1"]);
  assert.deepEqual(await byFilter({ tags: ["work", "home"] }), []);

  const byStatus = (status) => byFilter({ status });
  assert.deepEqual(await byStatus("pending_review"), ["a3", "a1"]);
  assert.deepEqual(await byStatus("accepted"), ["c000002", "a2", "c000001"]);
  assert.deepEqual(await byStatus("ignored"), ["a4"]);
  assert.deepEqual(await byStatus("pending"), ["c000002"]);
  assert.deepEqual(await byStatus("posted"), ["a4", "a3", "a2", "a1", "c000001"]);

  assert.deepEqual(
    await byFilter({
      date_from: "2026-01-12",
      date_to: "2026-01-15",
      account: "Card 1234",
    }),
    ["a4", "a3"],
  );

  assert.deepEqual(
    await byFilter({
      transaction_ids: ["a1", "a:a2", "c000001", "does-not-exist"],
    }),
    ["a2", "a1", "c000001"],
  );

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

  for (const badUpdates of [
    [],
    [{ transaction_id: "q1" }],
    [{ transaction_id: "q1", amount_cents: 999 }],
    [{ transaction_id: "q1", date: "2026-01-01" }],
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

  const tagsOnlyRes = await (
    await callTool("update_transactions", {
      updates: [{ transaction_id: "q2", tags: ["Payroll 2025"] }],
    })
  ).json();
  assert.deepEqual(tagsOnlyRes.result.structuredContent.updated_ids, ["q2"]);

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

  db.prepare("INSERT INTO decisions VALUES(?,?,?)").run(
    "a:tx-ignored",
    "ignored",
    "Other",
  );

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
  db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "c-pending",
    "2025-04-04",
    "Pending Hotel",
    99900,
    "Card",
    "Travel",
    "regular",
    "pending",
    "copilot",
    "{}",
  );
  db.prepare("INSERT OR IGNORE INTO tags(slug) VALUES(?),(?),(?)").run(
    "excluded-only",
    "beta",
    "pending-only",
  );
  db.prepare(
    "INSERT INTO transaction_tags(transaction_id, tag_slug) VALUES(?,?),(?,?),(?,?)",
  ).run("c-excluded", "excluded-only", "c-malformed", "beta", "c-pending", "pending-only");

  assert.equal(
    (await (await callTool("list_tags", { unexpected: true })).json()).error
      .code,
    -32602,
  );

  const res = await (
    await callTool("list_tags", undefined, ["transactions:read"])
  ).json();

  assert.deepEqual(res.result.structuredContent, {
    tags: [
      { tag: "work-trip", transaction_count: 2, total_spend_cents: 9500 },
      { tag: "meals", transaction_count: 1, total_spend_cents: 4000 },
      { tag: "hotel", transaction_count: 1, total_spend_cents: 3000 },
      { tag: "alpha", transaction_count: 1, total_spend_cents: 2500 },
      { tag: "beta", transaction_count: 1, total_spend_cents: 2500 },
      { tag: "bonus", transaction_count: 1, total_spend_cents: 0 },
      { tag: "pending-only", transaction_count: 1, total_spend_cents: 0 },
      { tag: "reimbursed", transaction_count: 1, total_spend_cents: 0 },
    ],
    count: 8,
  });

  await callTool("update_transactions", {
    updates: [{ transaction_id: "tx-income", tags: [] }],
  });
  const afterClear = (await (await callTool("list_tags", {})).json()).result
    .structuredContent;
  assert.ok(!afterClear.tags.some((t) => t.tag === "bonus"));

  db.close();
});

test("end-to-end Streamable HTTP MCP JSON-RPC session flow", async () => {
  const { db, callMcp } = createTestEnv();

  const initRes = await callMcp({
    id: 1,
    jsonrpc: "2.0",
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json();
  assert.equal(initBody.result.protocolVersion, "2025-11-25");

  const notifRes = await callMcp({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notifRes.status, 202);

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
