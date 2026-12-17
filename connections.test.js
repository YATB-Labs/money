import test from "node:test";
import assert from "node:assert/strict";
import { listConnections } from "./connections.js";
import { readFileSync } from "node:fs";
import vm from "node:vm";

test("page through owner grants and expose only display fields", async () => {
  const oauth = {
    async listUserGrants(owner, { cursor }) {
      assert.equal(owner, "owner");
      return cursor
        ? { items: [{ id: "second", clientId: "2", scope: [], createdAt: 12 }] }
        : {
            items: [
              {
                id: "first",
                clientId: "1",
                scope: ["transactions:write"],
                createdAt: 10,
                metadata: {
                  callback: "https://example.org/redirect",
                  secret: "hidden",
                },
              },
            ],
            cursor: "next",
          };
    },
    async lookupClient(id) {
      if (id === "2") throw Error();
      return { clientName: "Example", clientSecret: "hidden" };
    },
  };
  const result = await listConnections(oauth);
  assert.deepEqual(
    result.map((g) => g.name),
    ["", "Example"],
  );
  assert.equal(result[1].callback, "https://example.org/redirect");
  assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("show setup and empty state, escape client details, confirm revocation", async () => {
  const elements = {};
  let allow = false,
    revoked = null;
  const context = vm.createContext({
    document: { getElementById: (id) => (elements[id] ??= {}) },
    location: { origin: "https://example.org", host: "example.org" },
    window: {},
    confirm: () => allow,
    fetch: async (path, options) => {
      if (path === "/revoke") revoked = JSON.parse(options.body).id;
      return {
        ok: true,
        json: async () => [
          {
            name: "<script>",
            clientId: "id",
            id: "g1",
            scope: ["transactions:write"],
            createdAt: 123,
          },
        ],
      };
    },
  });
  const run = (s) => vm.runInContext(s, context);
  run(
    readFileSync("index.html", "utf8")
      .split("<script>")[1]
      .split("</script>")[0],
  );
  run('tab="Agents";connections=[];render()');
  assert.match(elements.body.innerHTML, /No agents authorized/);
  assert.match(elements.body.innerHTML, /https:\/\/example.org\/mcp/);
  assert.match(elements.body.innerHTML, /submit_transactions/);
  await run("refreshConnections()");
  assert.match(elements.body.innerHTML, /&lt;script&gt;/);
  await run("revoke(0)");
  assert.equal(revoked, null);
  allow = true;
  await run("revoke(0)");
  assert.equal(revoked, "g1");
  assert.match(elements.body.innerHTML, /No agents authorized/);
});
