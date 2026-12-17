import { betterAuth } from "better-auth";
import { passkey } from "@better-auth/passkey";

export function makeAuth(env) {
  const allowed = env.OWNER_EMAIL.toLowerCase();
  return betterAuth({
    appName: "Money",
    baseURL: env.ORIGIN,
    trustedOrigins: [env.ORIGIN],
    secret: env.AUTH_SECRET,
    database: env.DB,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 14,
      maxPasswordLength: 128,
    },
    advanced: {
      useSecureCookies: true,
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
      customRules: { "/sign-in/email": { window: 60, max: 5 } },
    },
    session: { expiresIn: 43200, updateAge: 3600 },
    databaseHooks: {
      user: {
        create: {
          before: async (user) =>
            user.email.toLowerCase() === allowed ? { data: user } : false,
        },
      },
    },
    plugins: [
      passkey({
        rpID: new URL(env.ORIGIN).hostname,
        rpName: "Money",
        origin: env.ORIGIN,
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
      }),
    ],
  });
}
const routes = new Set([
  "sign-in/email",
  "sign-up/email",
  "sign-out",
  "change-password",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  "passkey/generate-authenticate-options",
  "passkey/verify-authentication",
  "passkey/list-user-passkeys",
  "passkey/delete-passkey",
]);
export async function authRoute(r, env, auth) {
  const route = new URL(r.url).pathname.slice("/api/auth/".length);
  const denied = () => new Response(null, { status: 403 });
  if (!routes.has(route) || !["GET", "POST"].includes(r.method))
    return denied();
  if (
    r.method === "POST" &&
    (r.headers.get("Origin") !== env.ORIGIN ||
      !r.headers.get("content-type")?.startsWith("application/json"))
  )
    return denied();
  if (["sign-in/email", "sign-up/email"].includes(route)) {
    const data = await r
      .clone()
      .json()
      .catch(() => null);
    if (
      typeof data?.email !== "string" ||
      data.email.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()
    )
      return denied();
    if (route === "sign-up/email") {
      const invite = r.headers.get("X-Invitation") || "";
      const digest = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(invite),
          ),
        ),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
      if (
        !invite ||
        digest !== env.INVITE_HASH ||
        (await env.DB.prepare('SELECT 1 FROM "user" LIMIT 1').first())
      )
        return denied();
    }
  }
  const response = await auth.handler(r);
  const out = new Response(response.body, response);
  out.headers.set("Cache-Control", "private, no-store");
  return out;
}
