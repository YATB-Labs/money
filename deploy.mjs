import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const {
  CF_ACCOUNT_ID: account,
  CF_API_TOKEN: token,
  DB_ID: db,
  KV_ID: kv,
  OWNER_KEY: key,
  WORKER_NAME: name,
} = process.env;
if (
  !account ||
  !token ||
  !db ||
  !kv ||
  !/^[a-f0-9]{64}$/.test(key || "") ||
  !name ||
  !/^[a-z0-9-]+$/.test(name)
)
  throw Error("Check environment variables in README");
async function cf(path, method = "GET", body) {
  const headers = { Authorization: "Bearer " + token };
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + account + path,
    { method, headers, body },
  );
  const data = await response.json();
  if (!data.success)
    throw Error(
      "Cloudflare API failed at " + path + " (" + response.status + ")",
    );
  return data.result;
}
const { subdomain } = await cf("/workers/subdomain");
if (!subdomain) throw Error("Enable workers.dev in your account");
const origin = "https://" + name + "." + subdomain + ".workers.dev";
const path = "/workers/scripts/" + name;
if (
  (await cf("/workers/scripts")).some((x) => x.id === name) &&
  !process.argv.includes("--update")
)
  throw Error(
    "Worker exists. Use --update only for your own Money deployment.",
  );
await cf("/d1/database/" + db + "/query", "POST", {
  sql: readFileSync("schema.sql", "utf8"),
});
const form = new FormData();
form.append(
  "metadata",
  JSON.stringify({
    main_module: "worker.mjs",
    compatibility_date: "2026-12-01",
    bindings: [
      { name: "DB", type: "d1", id: db },
      { name: "OAUTH_KV", type: "kv_namespace", namespace_id: kv },
      { name: "ORIGIN", type: "plain_text", text: origin },
      {
        name: "OWNER_HASH",
        type: "secret_text",
        text: createHash("sha256")
          .update("Bearer " + key)
          .digest("hex"),
      },
    ],
  }),
);
form.append(
  "worker.mjs",
  new Blob([readFileSync("dist/worker.mjs")], {
    type: "application/javascript+module",
  }),
  "worker.mjs",
);
await cf(path, "PUT", form);
await cf(path + "/subdomain", "POST", {
  enabled: true,
  previews_enabled: false,
});
console.log(origin);
