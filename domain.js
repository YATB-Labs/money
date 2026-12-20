export const TYPES = ["regular", "income", "internal transfer"];
export const MAX_BATCH = 50;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 64;

const MAX_TEXT_LENGTH = 250;
export const REVIEW_QUEUE_GUARD =
  "l.source != 'copilot' AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.id = l.id)";

export const isPlainObject = (x) =>
  Boolean(x) && typeof x === "object" && !Array.isArray(x);

const uniqueSorted = (arr) => [...new Set(arr)].sort();

function groupBy(rows, keyFn, valFn) {
  const map = new Map();
  for (const row of rows || []) {
    const key = keyFn(row);
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(valFn(row));
  }
  return map;
}

export function normalizeTag(raw) {
  if (typeof raw !== "string") return null;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length >= 1 && slug.length <= MAX_TAG_LENGTH ? slug : null;
}

export function normalizeTags(arr) {
  if (!Array.isArray(arr))
    return { ok: false, error: "Tags must be an array" };
  if (arr.length > MAX_TAGS)
    return { ok: false, error: `At most ${MAX_TAGS} tags allowed` };
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string")
      return { ok: false, error: "Each tag must be a non-empty string" };
    const slug = normalizeTag(item);
    if (!slug)
      return { ok: false, error: `Invalid tag: ${JSON.stringify(item)}` };
    out.push(slug);
  }
  return { ok: true, tags: uniqueSorted(out) };
}

export function validateSplitItems(
  splits,
  parentCents,
  defaultKind,
  { amountKey = "cents", kindKey = "kind" } = {},
) {
  if (!Array.isArray(splits))
    return { ok: false, error: "Splits must be an array" };
  if (splits.length < 2)
    return { ok: false, error: "Splits must contain at least 2 items" };
  if (splits.length > MAX_BATCH)
    return { ok: false, error: `At most ${MAX_BATCH} split items allowed` };

  const allowedKeys = new Set([amountKey, "category", kindKey, "name", "tags"]);
  const normalizedSplits = [];
  let sum = 0;

  for (let i = 0; i < splits.length; i++) {
    const item = splits[i];
    if (!isPlainObject(item))
      return { ok: false, error: `Split item ${i} must be an object` };
    if (Object.keys(item).some((k) => !allowedKeys.has(k)))
      return { ok: false, error: `Split item ${i} has unsupported fields` };

    const cents = item[amountKey];
    if (!Number.isSafeInteger(cents) || Math.abs(cents) >= 1e12)
      return { ok: false, error: `Split item ${i} has invalid ${amountKey}` };

    if (typeof item.category !== "string")
      return { ok: false, error: `Split item ${i} must have a category` };
    const category = item.category.trim();
    if (!category || category.length > MAX_TEXT_LENGTH)
      return {
        ok: false,
        error: `Split item ${i} category must be 1-${MAX_TEXT_LENGTH} characters`,
      };

    const kind = item[kindKey] === undefined ? defaultKind : item[kindKey];
    if (!TYPES.includes(kind))
      return { ok: false, error: `Split item ${i} has invalid ${kindKey}` };

    let name = "";
    if (item.name !== undefined) {
      if (typeof item.name !== "string")
        return { ok: false, error: `Split item ${i} name must be a string` };
      name = item.name.trim();
      if (name.length > MAX_TEXT_LENGTH)
        return {
          ok: false,
          error: `Split item ${i} name must be at most ${MAX_TEXT_LENGTH} characters`,
        };
    }

    let tags = [];
    if (item.tags !== undefined) {
      const checked = normalizeTags(item.tags);
      if (!checked.ok)
        return { ok: false, error: `Split item ${i}: ${checked.error}` };
      tags = checked.tags;
    }

    sum += cents;
    normalizedSplits.push({ cents, category, kind, name, tags });
  }

  if (sum !== parentCents)
    return {
      ok: false,
      error: `Splits sum to ${sum} cents, which does not match parent amount of ${parentCents} cents.`,
    };

  return { ok: true, splits: normalizedSplits };
}

export function parseSplitRequest(body, { allowedKeys } = {}) {
  if (!isPlainObject(body))
    return { ok: false, error: "Invalid JSON body" };
  if (allowedKeys && Object.keys(body).some((k) => !allowedKeys.has(k)))
    return { ok: false, error: "Invalid split_transaction parameters" };
  if (body.unsplit !== undefined && typeof body.unsplit !== "boolean")
    return { ok: false, error: "unsplit must be a boolean" };

  if (body.unsplit === true) {
    if (
      body.splits !== undefined &&
      (!Array.isArray(body.splits) || body.splits.length > 0)
    )
      return {
        ok: false,
        error: "Cannot pass non-empty splits when unsplit is true",
      };
    return { ok: true, unsplit: true, splits: [] };
  }
  if (body.splits === undefined)
    return { ok: false, error: "Either splits or unsplit: true is required" };
  if (!Array.isArray(body.splits))
    return { ok: false, error: "Splits must be an array" };
  if (body.splits.length === 0)
    return { ok: true, unsplit: true, splits: [] };
  return { ok: true, unsplit: false, splits: body.splits };
}

export function buildSplitRecords(txId, splits) {
  return (splits || []).map((s, position) => ({
    id: `${txId}#${position}`,
    position,
    cents: s.cents,
    category: s.category,
    kind: s.kind,
    name: s.name || "",
    tags: uniqueSorted(s.tags || []),
  }));
}

export function effectiveEntries(tx) {
  const parentTags = tx.tags || [];
  if (tx.splits?.length > 0) {
    return tx.splits.map((s) => ({
      cents: s.cents,
      category: s.category,
      kind: s.kind,
      name: s.name || tx.name,
      tags: uniqueSorted([...parentTags, ...(s.tags || [])]),
    }));
  }
  return [
    {
      cents: tx.cents,
      category: tx.override ?? tx.category,
      kind: tx.kind,
      name: tx.name,
      tags: uniqueSorted(parentTags),
    },
  ];
}

export async function hydrateTransactions(DB, rows) {
  if (!rows?.length) return [];
  const idsJson = JSON.stringify([...new Set(rows.map((r) => r.id))]);
  const [txTagRes, splitRes, splitTagRes] = await DB.batch([
    DB.prepare(
      "SELECT transaction_id, tag_slug FROM transaction_tags WHERE transaction_id IN (SELECT value FROM json_each(?)) ORDER BY transaction_id, tag_slug",
    ).bind(idsJson),
    DB.prepare(
      "SELECT id, transaction_id, position, cents, category, kind, name FROM transaction_splits WHERE transaction_id IN (SELECT value FROM json_each(?)) ORDER BY transaction_id, position",
    ).bind(idsJson),
    DB.prepare(
      "SELECT st.split_id, st.tag_slug FROM split_tags st JOIN transaction_splits ts ON ts.id = st.split_id WHERE ts.transaction_id IN (SELECT value FROM json_each(?)) ORDER BY st.split_id, st.tag_slug",
    ).bind(idsJson),
  ]);

  const txTagsMap = groupBy(
    txTagRes?.results,
    (r) => r.transaction_id,
    (r) => r.tag_slug,
  );
  const splitTagsMap = groupBy(
    splitTagRes?.results,
    (r) => r.split_id,
    (r) => r.tag_slug,
  );
  const splitsMap = groupBy(
    splitRes?.results,
    (r) => r.transaction_id,
    (r) => ({
      id: r.id,
      position: r.position,
      cents: r.cents,
      category: r.category,
      kind: r.kind,
      name: r.name,
      tags: splitTagsMap.get(r.id) || [],
    }),
  );

  return rows.map((row) => ({
    ...row,
    tags: txTagsMap.get(row.id) || [],
    splits: splitsMap.get(row.id) || [],
  }));
}

export function reviewQueueTouchStatement(DB, txId) {
  return DB.prepare(
    `UPDATE ledger SET name = name WHERE id = ? AND EXISTS (SELECT 1 FROM ledger l WHERE l.id = ledger.id AND ${REVIEW_QUEUE_GUARD})`,
  ).bind(txId);
}

const guardClause = (guardReviewQueue) =>
  guardReviewQueue
    ? ` AND EXISTS (SELECT 1 FROM ledger l WHERE l.id = ? AND ${REVIEW_QUEUE_GUARD})`
    : "";

export function replaceTransactionTagsStatements(
  DB,
  txId,
  tags,
  { guardReviewQueue = false } = {},
) {
  const cleanTags = uniqueSorted(tags || []);
  const guardSql = guardClause(guardReviewQueue);
  const guardBind = guardReviewQueue ? [txId] : [];
  const stmts = [
    DB.prepare(
      `DELETE FROM transaction_tags WHERE transaction_id = ?${guardSql}`,
    ).bind(txId, ...guardBind),
  ];

  if (cleanTags.length) {
    const tagsJson = JSON.stringify(cleanTags);
    stmts.push(
      DB.prepare(
        `INSERT OR IGNORE INTO tags(slug) SELECT value FROM json_each(?) WHERE 1=1${guardSql}`,
      ).bind(tagsJson, ...guardBind),
      DB.prepare(
        `INSERT OR IGNORE INTO transaction_tags(transaction_id, tag_slug) SELECT ?, value FROM json_each(?) WHERE 1=1${guardSql}`,
      ).bind(txId, tagsJson, ...guardBind),
    );
  }
  return stmts;
}

export function replaceTransactionSplitsStatements(
  DB,
  txId,
  splits,
  { guardReviewQueue = false } = {},
) {
  const guardSql = guardClause(guardReviewQueue);
  const guardBind = guardReviewQueue ? [txId] : [];
  const records = buildSplitRecords(txId, splits);

  const stmts = [
    DB.prepare(
      `DELETE FROM split_tags WHERE split_id IN (SELECT id FROM transaction_splits WHERE transaction_id = ?)${guardSql}`,
    ).bind(txId, ...guardBind),
    DB.prepare(
      `DELETE FROM transaction_splits WHERE transaction_id = ?${guardSql}`,
    ).bind(txId, ...guardBind),
  ];

  if (records.length) {
    stmts.push(
      DB.prepare(
        `INSERT INTO transaction_splits(id, transaction_id, position, cents, category, kind, name) SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.position'), json_extract(value, '$.cents'), json_extract(value, '$.category'), json_extract(value, '$.kind'), json_extract(value, '$.name') FROM json_each(?) WHERE 1=1${guardSql}`,
      ).bind(txId, JSON.stringify(records), ...guardBind),
    );

    const allSplitTags = uniqueSorted(records.flatMap((r) => r.tags));
    if (allSplitTags.length) {
      const splitTagPairs = records.flatMap((r) =>
        r.tags.map((tag) => ({ split_id: r.id, tag_slug: tag })),
      );
      stmts.push(
        DB.prepare(
          `INSERT OR IGNORE INTO tags(slug) SELECT value FROM json_each(?) WHERE 1=1${guardSql}`,
        ).bind(JSON.stringify(allSplitTags), ...guardBind),
        DB.prepare(
          `INSERT OR IGNORE INTO split_tags(split_id, tag_slug) SELECT json_extract(value, '$.split_id'), json_extract(value, '$.tag_slug') FROM json_each(?) WHERE 1=1${guardSql}`,
        ).bind(JSON.stringify(splitTagPairs), ...guardBind),
      );
    }
  }
  return stmts;
}

function isExcludedRaw(raw) {
  if (typeof raw !== "string") return false;
  try {
    return JSON.parse(raw)?.excluded === "true";
  } catch {
    return false;
  }
}

export async function listTagSummaries(DB) {
  const { results: rawRows = [] } = await DB.prepare(
    "SELECT l.id, l.name, l.cents, l.category, l.kind, l.status, l.raw, d.state, d.category AS override FROM ledger l LEFT JOIN decisions d ON l.id = d.id WHERE COALESCE(d.state, '') != 'ignored' AND (EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = l.id) OR EXISTS (SELECT 1 FROM transaction_splits ts JOIN split_tags st ON st.split_id = ts.id WHERE ts.transaction_id = l.id))",
  ).all();

  const eligible = rawRows.filter((row) => !isExcludedRaw(row.raw));
  if (!eligible.length) return [];

  const hydrated = await hydrateTransactions(DB, eligible);
  const stats = new Map();

  for (const tx of hydrated) {
    const entries = effectiveEntries(tx);
    const txTags = new Set(entries.flatMap((e) => e.tags));

    for (const tag of txTags) {
      let item = stats.get(tag);
      if (!item) {
        item = { tag, transaction_count: 0, total_spend_cents: 0 };
        stats.set(tag, item);
      }
      item.transaction_count += 1;
    }

    if (tx.status !== "posted") continue;
    for (const entry of entries) {
      if (entry.kind !== "regular") continue;
      for (const tag of entry.tags) {
        const item = stats.get(tag);
        if (item) item.total_spend_cents += entry.cents;
      }
    }
  }

  return [...stats.values()].sort(
    (a, b) =>
      b.total_spend_cents - a.total_spend_cents ||
      (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0),
  );
}
