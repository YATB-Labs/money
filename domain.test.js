import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  effectiveEntries,
  normalizeTag,
  normalizeTags,
  validateSplitItems,
} from "./domain.js";
import { createTestEnv, sampleRow } from "./sqlite-env.js";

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

  const entries = effectiveEntries({
    cents: 3000,
    category: "Shopping",
    kind: "regular",
    name: "Target",
    tags: ["work"],
    splits: [
      {
        cents: 2000,
        category: "Groceries",
        kind: "regular",
        name: "",
        tags: ["food", "work"],
      },
      {
        cents: 1000,
        category: "Office",
        kind: "regular",
        name: "Notebooks",
        tags: ["reimbursable"],
      },
    ],
  });
  assert.deepEqual(entries, [
    {
      cents: 2000,
      category: "Groceries",
      kind: "regular",
      name: "Target",
      tags: ["food", "work"],
    },
    {
      cents: 1000,
      category: "Office",
      kind: "regular",
      name: "Notebooks",
      tags: ["reimbursable", "work"],
    },
  ]);
});
