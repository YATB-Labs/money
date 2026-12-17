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
  type: { enum: ["regular", "income", "internal transfer"] },
};
const tool = {
  name: "submit_transactions",
  description:
    "Submit posted USD transactions and suggested categories for owner review. Skip pending entries. Repeat stable IDs safely. No banking credentials or full account numbers.",
  inputSchema: {
    type: "object",
    required: ["transactions"],
    additionalProperties: false,
    properties: {
      transactions: {
        type: "array",
        minItems: 1,
        maxItems: 50,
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
export function valid(x) {
  return (
    x &&
    Object.keys(x).length === 7 &&
    Object.keys(fields).every((k) =>
      k === "amount_cents"
        ? Number.isSafeInteger(x[k]) && Math.abs(x[k]) < 1e12
        : typeof x[k] === "string" && x[k].trim() && x[k].length <= 250,
    ) &&
    fields.type.enum.includes(x.type) &&
    /^\d{4}-\d\d-\d\d$/.test(x.date) &&
    Number.isFinite(Date.parse(x.date)) &&
    new Date(x.date).toISOString().startsWith(x.date)
  );
}
export const apiHandler = {
  async fetch(r, { DB }, ctx) {
    if (!ctx.auth?.scope.includes("transactions:write"))
      return new Response(null, { status: 403 });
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
    if (m.method === "tools/list") return reply({ tools: [tool] });
    if (m.method !== "tools/call")
      return reply(undefined, { code: -32601, message: "Unknown method" });
    const a = m.params?.arguments,
      rows = a?.transactions;
    if (
      m.params?.name !== tool.name ||
      Object.keys(a || {}).length !== 1 ||
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > 50 ||
      !rows.every(valid)
    )
      return reply(undefined, {
        code: -32602,
        message: "Invalid transactions",
      });
    await DB.batch(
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
          "agent:" + ctx.auth.clientId,
          JSON.stringify(x),
        ),
      ),
    );
    return reply({
      content: [
        {
          type: "text",
          text: "Batch processed. New IDs queued for owner review. Existing IDs unchanged.",
        },
      ],
    });
  },
};
