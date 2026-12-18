const TYPES = ["regular", "income", "internal transfer"];
const STATUS_FILTERS = [
  "pending_review",
  "accepted",
  "ignored",
  "posted",
  "pending",
];
const MAX_BATCH = 50;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const fields = {
  transaction_id: {
    type: "string",
    description: "Stable provider transaction ID, never a bank credential",
  },
  account: {
    type: "string",
    description: "Stable account nickname, no account numbers",
  },
  date: { type: "string", format: "date" },
  name: { type: "string" },
  amount_cents: {
    type: "integer",
    description: "USD cents. Positive spending, negative inflows.",
  },
  category: { type: "string" },
  type: { type: "string", enum: TYPES },
};

const submitTool = {
  name: "submit_transactions",
  description:
    "Submit posted USD transactions and suggested categories for owner review. Skip pending entries. Repeat stable IDs safely (existing IDs are left unchanged). No banking credentials or full account numbers.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["transactions"],
    additionalProperties: false,
    properties: {
      transactions: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BATCH,
        items: {
          type: "object",
          properties: fields,
          required: Object.keys(fields),
          additionalProperties: false,
        },
      },
    },
  },
};

const listTool = {
  name: "list_transactions",
  description:
    "List stored transactions (review queue and ledger rows) for reconciliation. Supports optional date, account, status, and transaction_ids filters with cursor pagination. Never returns banking credentials or full account numbers.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      date_from: {
        type: "string",
        format: "date",
        description: "Inclusive start date (YYYY-MM-DD).",
      },
      date_to: {
        type: "string",
        format: "date",
        description: "Inclusive end date (YYYY-MM-DD).",
      },
      account: {
        type: "string",
        description: "Exact account nickname to filter by.",
      },
      status: {
        type: "string",
        enum: STATUS_FILTERS,
        description:
          "Filter by review state ('pending_review', 'accepted', 'ignored') or ledger settlement status ('posted', 'pending'). Omit to return all rows.",
      },
      transaction_ids: {
        type: "array",
        minItems: 1,
        maxItems: MAX_LIMIT,
        items: { type: "string" },
        description: "Specific transaction IDs to fetch.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: "Maximum rows per page (1-200, default 50).",
      },
      cursor: {
        type: "string",
        description: "Opaque pagination cursor from a previous response.",
      },
    },
  },
};

const updateTool = {
  name: "update_transactions",
  description:
    "Partially update category, type, and/or name on existing transactions still in the owner review queue. Owner-approved, ignored, and imported rows are never modified.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["updates"],
    additionalProperties: false,
    properties: {
      updates: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BATCH,
        items: {
          type: "object",
          required: ["transaction_id"],
          additionalProperties: false,
          properties: {
            transaction_id: fields.transaction_id,
            category: fields.category,
            type: fields.type,
            name: fields.name,
          },
        },
      },
    },
  },
};

const LIST_KEYS = new Set(Object.keys(listTool.inputSchema.properties));
const UPDATE_KEYS = new Set(["transaction_id", "category", "type", "name"]);

const isPlainObject = (x) =>
  Boolean(x) && typeof x === "object" && !Array.isArray(x);

const isNonEmptyString = (v, max = 250) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;

const isValidDate = (s) =>
  typeof s === "string" &&
  /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString().startsWith(s);

export function valid(x) {
  return (
    isPlainObject(x) &&
    Object.keys(x).length === 7 &&
    Object.keys(fields).every((k) =>
      k === "amount_cents"
        ? Number.isSafeInteger(x[k]) && Math.abs(x[k]) < 1e12
        : isNonEmptyString(x[k]),
    ) &&
    TYPES.includes(x.type) &&
    isValidDate(x.date)
  );
}

export function validUpdate(x) {
  if (!isPlainObject(x)) return false;
  const keys = Object.keys(x);
  if (keys.length < 2 || keys.some((k) => !UPDATE_KEYS.has(k))) return false;
  if (!isNonEmptyString(x.transaction_id)) return false;
  if ("category" in x && !isNonEmptyString(x.category)) return false;
  if ("name" in x && !isNonEmptyString(x.name)) return false;
  if ("type" in x && !TYPES.includes(x.type)) return false;
  return true;
}

function sanitizeAccount(account) {
  return String(account).replace(/(?:\d[\s-]?){7,}\d/g, (m) => {
    const digits = m.replace(/\D/g, "");
    return digits.length >= 8 ? "****" + digits.slice(-4) : m;
  });
}

function encodeCursor(day, seq) {
  return btoa(`${day}:${seq}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeCursor(token) {
  if (!isNonEmptyString(token, 100) || !/^[A-Za-z0-9_-]+$/.test(token))
    return null;
  try {
    const padded = token.replaceAll("-", "+").replaceAll("_", "/");
    const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const match = /^(\d{4}-\d\d-\d\d):([1-9]\d*)$/.exec(raw);
    if (!match) return null;
    const [, day, seqStr] = match;
    const seq = Number(seqStr);
    if (!isValidDate(day) || !Number.isSafeInteger(seq) || seq < 1) return null;
    return { day, seq };
  } catch {
    return null;
  }
}

const plural = (n, singular, pluralWord = singular + "s") =>
  `${n} ${n === 1 ? singular : pluralWord}`;

const toolResult = (summary, structuredContent) => ({
  content: [
    { type: "text", text: summary },
    { type: "text", text: JSON.stringify(structuredContent) },
  ],
  structuredContent,
});

const changeCount = (res) => res?.meta?.changes ?? res?.changes ?? 0;

async function handleSubmit(a, DB, clientId, reply) {
  const rows = a?.transactions;
  if (
    !isPlainObject(a) ||
    Object.keys(a).length !== 1 ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > MAX_BATCH ||
    !rows.every(valid)
  )
    return reply(undefined, { code: -32602, message: "Invalid transactions" });

  const results = await DB.batch(
    rows.map((x) =>
      DB.prepare(
        "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,'posted',?,?) ON CONFLICT(id) DO NOTHING",
      ).bind(
        "a:" + x.transaction_id,
        x.date,
        x.name,
        x.amount_cents,
        x.account,
        x.category,
        x.type,
        "agent:" + clientId,
        JSON.stringify(x),
      ),
    ),
  );

  let inserted = 0;
  const duplicate_ids = [];
  for (let i = 0; i < rows.length; i++) {
    if (changeCount(results[i]) > 0) inserted++;
    else duplicate_ids.push(rows[i].transaction_id);
  }
  const structured = {
    submitted: rows.length,
    inserted,
    duplicates: duplicate_ids.length,
    duplicate_ids,
  };
  const summary = `Processed ${plural(structured.submitted, "transaction")}: ${structured.inserted} inserted for owner review, ${plural(structured.duplicates, "duplicate")} skipped.`;
  return reply(toolResult(summary, structured));
}

async function handleList(rawArgs, DB, reply) {
  const a = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(a) || Object.keys(a).some((k) => !LIST_KEYS.has(k)))
    return reply(undefined, {
      code: -32602,
      message: "Invalid list_transactions parameters",
    });

  if (a.date_from !== undefined && !isValidDate(a.date_from))
    return reply(undefined, { code: -32602, message: "Invalid date_from" });
  if (a.date_to !== undefined && !isValidDate(a.date_to))
    return reply(undefined, { code: -32602, message: "Invalid date_to" });
  if (a.date_from && a.date_to && a.date_from > a.date_to)
    return reply(undefined, {
      code: -32602,
      message: "date_from must be <= date_to",
    });
  if (a.account !== undefined && !isNonEmptyString(a.account))
    return reply(undefined, { code: -32602, message: "Invalid account" });
  if (a.status !== undefined && !STATUS_FILTERS.includes(a.status))
    return reply(undefined, { code: -32602, message: "Invalid status" });
  if (
    a.transaction_ids !== undefined &&
    (!Array.isArray(a.transaction_ids) ||
      !a.transaction_ids.length ||
      a.transaction_ids.length > MAX_LIMIT ||
      !a.transaction_ids.every((id) => isNonEmptyString(id)))
  )
    return reply(undefined, {
      code: -32602,
      message: "Invalid transaction_ids",
    });

  const limit = a.limit === undefined ? DEFAULT_LIMIT : a.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    return reply(undefined, { code: -32602, message: "Invalid limit" });

  let cursor = null;
  if (a.cursor !== undefined) {
    cursor = decodeCursor(a.cursor);
    if (!cursor)
      return reply(undefined, { code: -32602, message: "Invalid cursor" });
  }

  const where = [];
  const params = [];
  if (a.date_from) {
    where.push("l.day >= ?");
    params.push(a.date_from);
  }
  if (a.date_to) {
    where.push("l.day <= ?");
    params.push(a.date_to);
  }
  if (a.account) {
    where.push("l.account = ?");
    params.push(a.account);
  }
  if (a.status === "pending_review") {
    where.push("l.source != 'copilot' AND d.state IS NULL");
  } else if (a.status === "accepted") {
    where.push(
      "(d.state = 'accepted' OR (l.source = 'copilot' AND d.state IS NULL))",
    );
  } else if (a.status === "ignored") {
    where.push("d.state = 'ignored'");
  } else if (a.status === "posted" || a.status === "pending") {
    where.push("l.status = ?");
    params.push(a.status);
  }
  if (a.transaction_ids) {
    const expandedIds = [
      ...new Set(
        a.transaction_ids.flatMap((id) =>
          id.startsWith("a:") ? [id] : ["a:" + id, id],
        ),
      ),
    ];
    where.push("l.id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(expandedIds));
  }
  if (cursor) {
    where.push("(l.day < ? OR (l.day = ? AND l.rowid < ?))");
    params.push(cursor.day, cursor.day, cursor.seq);
  }

  const sql =
    "SELECT l.rowid AS seq, l.id, l.day, l.name, l.cents, l.account, l.category, l.kind, l.status, l.source, d.state, d.category AS override " +
    "FROM ledger l LEFT JOIN decisions d ON l.id = d.id" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY l.day DESC, l.rowid DESC LIMIT ?";
  params.push(limit + 1);

  const { results: rawRows = [] } = await DB.prepare(sql)
    .bind(...params)
    .all();

  const has_more = rawRows.length > limit;
  const page = has_more ? rawRows.slice(0, limit) : rawRows;
  const next_cursor = has_more
    ? encodeCursor(page.at(-1).day, page.at(-1).seq)
    : null;
  const transactions = page.map((row) => ({
    transaction_id: row.id.startsWith("a:") ? row.id.slice(2) : row.id,
    date: row.day,
    name: row.name,
    amount_cents: row.cents,
    account: sanitizeAccount(row.account),
    category: row.override ?? row.category,
    type: row.kind,
    status: row.status,
    review_state:
      row.state ?? (row.source === "copilot" ? "accepted" : "pending_review"),
    source: row.source === "copilot" ? "copilot" : "agent",
  }));
  const structured = {
    transactions,
    count: transactions.length,
    has_more,
    next_cursor,
  };
  const summary = `Returned ${plural(structured.count, "transaction")}${has_more ? " (more available; pass cursor for next page)" : ""}.`;
  return reply(toolResult(summary, structured));
}

async function handleUpdate(a, DB, reply) {
  const updates = a?.updates;
  if (
    !isPlainObject(a) ||
    Object.keys(a).length !== 1 ||
    !Array.isArray(updates) ||
    !updates.length ||
    updates.length > MAX_BATCH ||
    !updates.every(validUpdate)
  )
    return reply(undefined, { code: -32602, message: "Invalid updates" });

  const targetIds = updates.map((u) =>
    u.transaction_id.startsWith("a:")
      ? u.transaction_id
      : "a:" + u.transaction_id,
  );
  const candidateIds = [
    ...new Set(
      updates.flatMap((u) =>
        u.transaction_id.startsWith("a:")
          ? [u.transaction_id]
          : ["a:" + u.transaction_id, u.transaction_id],
      ),
    ),
  ];

  const results = await DB.batch([
    ...updates.map((u, i) =>
      DB.prepare(
        "UPDATE ledger SET category=COALESCE(?,category), kind=COALESCE(?,kind), name=COALESCE(?,name) WHERE id=? AND source!='copilot' AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.id=ledger.id)",
      ).bind(
        u.category ?? null,
        u.type ?? null,
        u.name ?? null,
        targetIds[i],
      ),
    ),
    DB.prepare(
      "SELECT id FROM ledger WHERE id IN (SELECT value FROM json_each(?))",
    ).bind(JSON.stringify(candidateIds)),
  ]);

  const existingIds = new Set(
    (results.at(-1)?.results || []).map((row) => row.id),
  );
  const updated_ids = [];
  const not_found_ids = [];
  const skipped_approved_ids = [];
  for (let i = 0; i < updates.length; i++) {
    const tid = updates[i].transaction_id;
    if (changeCount(results[i]) > 0) updated_ids.push(tid);
    else if (existingIds.has(targetIds[i]) || existingIds.has(tid))
      skipped_approved_ids.push(tid);
    else not_found_ids.push(tid);
  }

  const structured = {
    requested: updates.length,
    updated: updated_ids.length,
    not_found: not_found_ids.length,
    skipped_approved: skipped_approved_ids.length,
    updated_ids,
    not_found_ids,
    skipped_approved_ids,
  };
  const summary = `Processed ${plural(structured.requested, "update")}: ${structured.updated} updated, ${structured.skipped_approved} skipped (already reviewed), ${structured.not_found} not found.`;
  return reply(toolResult(summary, structured));
}

export const apiHandler = {
  async fetch(r, { DB }, ctx) {
    const scope = Array.isArray(ctx.auth?.scope) ? ctx.auth.scope : [];
    const hasWrite = scope.includes("transactions:write");
    const hasRead = hasWrite || scope.includes("transactions:read");
    if (!hasRead) return new Response(null, { status: 403 });
    if (r.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const m = await r.json().catch(() => null);
    if (!m || m.jsonrpc !== "2.0" || !m.method)
      return Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid request" },
        },
        { status: 400 },
      );
    if (m.id === undefined) return new Response(null, { status: 202 });
    const reply = (result, error) =>
      Response.json({ jsonrpc: "2.0", id: m.id, result, error });
    if (m.method === "initialize") {
      const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
      return reply({
        protocolVersion: versions.includes(m.params?.protocolVersion)
          ? m.params.protocolVersion
          : versions.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: "money", version: "1.0.0" },
      });
    }
    if (m.method === "ping") return reply({});
    if (m.method === "tools/list")
      return reply({
        tools: hasWrite ? [submitTool, listTool, updateTool] : [listTool],
      });
    if (m.method !== "tools/call")
      return reply(undefined, { code: -32601, message: "Unknown method" });

    const name = m.params?.name;
    if (name === listTool.name)
      return handleList(m.params?.arguments, DB, reply);
    if (name === submitTool.name) {
      if (!hasWrite) return new Response(null, { status: 403 });
      return handleSubmit(m.params?.arguments, DB, ctx.auth.clientId, reply);
    }
    if (name === updateTool.name) {
      if (!hasWrite) return new Response(null, { status: 403 });
      return handleUpdate(m.params?.arguments, DB, reply);
    }
    return reply(undefined, { code: -32602, message: "Unknown tool" });
  },
};
