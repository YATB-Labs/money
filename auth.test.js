import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { authRoute } from "./auth.js";

test("only the invited owner may register once, and cross-origin requests fail", async () => {
  const invite = randomBytes(32).toString("hex");
  let registered = false;
  const env = {
    ORIGIN: "https://example.org",
    OWNER_EMAIL: "owner@example.org",
    INVITE_HASH: createHash("sha256").update(invite).digest("hex"),
    DB: { prepare: () => ({ first: async () => registered }) },
  };
  const auth = { handler: async () => new Response("ok") };
  async function check(route, email, token, origin = env.ORIGIN) {
    const r = new Request(env.ORIGIN + "/api/auth/" + route, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-Invitation": token,
      },
      body: JSON.stringify({ email }),
    });
    return (await authRoute(r, env, auth)).status;
  }
  const signup = "sign-up/email";
  assert.equal(await check(signup, "other@example.org", invite), 403);
  assert.equal(await check(signup, env.OWNER_EMAIL, ""), 403);
  assert.equal(await check(signup, env.OWNER_EMAIL, invite), 200);
  registered = true;
  assert.equal(await check(signup, env.OWNER_EMAIL, invite), 403);
  assert.equal(await check("sign-in/email", "other@example.org", ""), 403);
  assert.equal(
    await check(
      "sign-in/email",
      env.OWNER_EMAIL,
      "",
      "https://other.example.org",
    ),
    403,
  );
  assert.equal(await check("change-email", env.OWNER_EMAIL, ""), 403);
});
