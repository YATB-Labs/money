import test from "node:test";
import assert from "node:assert/strict";
import { createTestEnv, registerWorkerHooks, sampleRow } from "./sqlite-env.js";

registerWorkerHooks();
const { createDefaultHandler } = await import("./worker.js");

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
        body:
          typeof body === "string"
            ? body
            : body !== undefined
              ? JSON.stringify(body)
              : undefined,
      }),
      env,
    );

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

  const splitCopilot = await req("/splits", {
    method: "POST",
    body: {
      id: "c100",
      splits: [
        { cents: 4000, category: "Groceries", tags: ["Food"] },
        {
          cents: 2000,
          category: "Home",
          kind: "regular",
          name: "Soap",
          tags: ["Old"],
        },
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

  const tagRes = await req("/tags", {
    method: "POST",
    body: { id: "c100", tags: ["Weekend Run", "weekend_run", "Home"] },
  });
  assert.equal(tagRes.status, 200);
  assert.deepEqual(await tagRes.json(), {
    ok: true,
    tags: ["home", "weekend-run"],
  });

  const dataRes = await req("/data?after=0");
  assert.equal(dataRes.status, 200);
  const rows = await dataRes.json();
  assert.equal(rows.length, 3);
  const c100 = rows.find((r) => r.id === "c100");
  assert.deepEqual(c100.tags, ["home", "weekend-run"]);
  assert.deepEqual(c100.splits, splitCopilotJson.splits);
  assert.deepEqual(rows.find((r) => r.id === "a:rev1").tags, ["initial"]);

  const emptyData = await (await req("/data?after=9999")).json();
  assert.deepEqual(emptyData, []);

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
      .prepare(
        "SELECT split_id, tag_slug FROM split_tags WHERE split_id LIKE 'c100#%'",
      )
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

  const clearTags = await req("/tags", {
    method: "POST",
    body: { id: "c100", tags: [] },
  });
  assert.equal(clearTags.status, 200);
  assert.deepEqual(await clearTags.json(), { ok: true, tags: [] });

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
    assert.equal(
      errRes.status,
      400,
      `Expected 400 for ${path} ${JSON.stringify(body)}`,
    );
    const errJson = await errRes.json();
    assert.equal(typeof errJson.error, "string");
    assert.ok(errJson.error.length > 0);
  }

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
