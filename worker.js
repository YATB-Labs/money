import { listConnections } from "./connections.js";
import { makeAuth, authRoute } from "./auth.js";
import OAuthProvider, {
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { apiHandler } from "./mcp.js";
import {
  hydrateTransactions,
  isPlainObject,
  normalizeTags,
  replaceTransactionSplitsStatements,
  replaceTransactionTagsStatements,
  validateSplitItems,
} from "./domain.js";
import page from "./index.html";
const escape = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const html = (s, referrerPolicy = headers["Referrer-Policy"]) =>
  new Response(s, {
    headers: {
      ...headers,
      "Referrer-Policy": referrerPolicy,
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
const deny = () => new Response("Access denied", { status: 403, headers });
const badRequest = (error) =>
  Response.json({ error }, { status: 400, headers });

export function createDefaultHandler({
  page: htmlPage = page,
  getAuth = makeAuth,
  handleAuthRoute = authRoute,
} = {}) {
  return {
    async fetch(r, env) {
      const { DB, OAUTH_PROVIDER: o } = env,
        u = new URL(r.url),
        path = u.pathname;
      if (path === "/") return html(htmlPage);
      if (
        r.method === "POST" &&
        r.headers.has("Origin") &&
        r.headers.get("Origin") !== u.origin
      )
        return deny();
      const auth = getAuth(env);
      if (path.startsWith("/api/auth/")) return handleAuthRoute(r, env, auth);
      const session = await auth.api.getSession({ headers: r.headers });
      const signedIn =
        session?.user.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
      if (!signedIn) {
        if (path === "/authorize" && r.method === "GET") return html(htmlPage);
        return deny();
      }
      if (r.method === "POST" && r.headers.get("Origin") !== u.origin)
        return deny();
      if (path === "/session") return Response.json({ ok: true }, { headers });
      if (path === "/authorize") {
        const q = await o.parseAuthRequest(r).catch(() => null);
        if (
          !q ||
          !q.codeChallenge ||
          q.codeChallengeMethod !== "S256" ||
          q.scope.some(
            (s) =>
              ![
                "transactions:read",
                "transactions:write",
                "offline_access",
              ].includes(s),
          )
        )
          return deny();
        const requestedScopes = [
          ...new Set(
            q.scope.filter((x) =>
              ["transactions:read", "transactions:write"].includes(x),
            ),
          ),
        ];
        const grantedScopes = [
          ...(requestedScopes.length ? requestedScopes : ["transactions:write"]),
          ...(q.scope.includes("offline_access") ? ["offline_access"] : []),
        ];
        const readOnly =
          grantedScopes.includes("transactions:read") &&
          !grantedScopes.includes("transactions:write");
        if (r.method === "GET")
          return html(
            `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Authorize Money</title><main style="font:17px/1.6 system-ui;max-width:480px;margin:10vh auto;padding:24px;overflow-wrap:anywhere"><h1>${readOnly ? "Allow read-only transaction access?" : "Allow transaction access?"}</h1>Client ID <bdi>${escape(q.clientId)}</bdi><p>Redirect to <bdi>${escape(q.redirectUri)}</bdi></p><p>Only approve a client and callback you recognize. ${readOnly ? "This allows listing stored transactions and tags for reconciliation until revoked or expired. No writes or bank access." : "This allows submitting transactions, listing stored transactions and tags to reconcile, and updating or splitting unreviewed items in your review queue until revoked or expired. Owner-approved edits stay protected and there is no bank access."}</p><form method=post><button name=action value=yes>Allow</button><button formnovalidate name=action value=no>Deny</button></form></main>`,
            // Preserve Origin on the consent POST without forwarding OAuth query parameters.
            "strict-origin",
          );
        if (r.method !== "POST" || r.headers.get("Origin") !== u.origin)
          return deny();
        const f = await r.formData();
        if (f.get("action") !== "yes")
          return Response.redirect(
            authorizationErrorRedirect(q, "access_denied"),
            303,
          );
        const { redirectTo } = await o.completeAuthorization({
          request: q,
          userId: "owner",
          metadata: { callback: q.redirectUri },
          scope: grantedScopes,
          props: { role: readOnly ? "reader" : "writer" },
        });
        return new Response(null, {
          status: 303,
          headers: { ...headers, Location: redirectTo },
        });
      }
      const json = (x) => Response.json(x, { headers });
      if (path === "/data") {
        const after = Number(u.searchParams.get("after") || 0);
        const rows = (
          await DB.prepare(
            "SELECT l.rowid AS seq,l.*,d.state,d.category AS override FROM ledger l LEFT JOIN decisions d ON l.id=d.id WHERE l.rowid>? ORDER BY l.rowid LIMIT 1000",
          )
            .bind(after)
            .all()
        ).results;
        return json(await hydrateTransactions(DB, rows));
      }
      if (path === "/connections" && r.method === "GET")
        return json(await listConnections(o));
      if (path === "/settings")
        return json({
          views: (await DB.prepare("SELECT * FROM snapshots").all()).results,
          budgets: (await DB.prepare("SELECT * FROM budgets").all()).results,
        });
      if (r.method === "POST") {
        if (path === "/splits") {
          const x = await r.json().catch(() => null);
          if (!isPlainObject(x)) return badRequest("Invalid JSON body");
          if (typeof x.id !== "string" || !x.id.trim())
            return badRequest("Transaction id is required");
          if (x.unsplit !== undefined && typeof x.unsplit !== "boolean")
            return badRequest("unsplit must be a boolean");
          const parent = await DB.prepare(
            "SELECT id, cents, kind FROM ledger WHERE id = ?",
          )
            .bind(x.id)
            .first();
          if (!parent) return badRequest("Transaction not found");
          if (x.unsplit === true) {
            if (
              x.splits !== undefined &&
              (!Array.isArray(x.splits) || x.splits.length > 0)
            )
              return badRequest(
                "Cannot pass non-empty splits when unsplit is true",
              );
            await DB.batch(
              replaceTransactionSplitsStatements(DB, parent.id, []),
            );
            return json({ ok: true, splits: [] });
          }
          if (Array.isArray(x.splits) && x.splits.length === 0) {
            await DB.batch(
              replaceTransactionSplitsStatements(DB, parent.id, []),
            );
            return json({ ok: true, splits: [] });
          }
          const checked = validateSplitItems(
            x.splits,
            parent.cents,
            parent.kind,
            { amountKey: "cents", kindKey: "kind" },
          );
          if (!checked.ok) return badRequest(checked.error);
          await DB.batch(
            replaceTransactionSplitsStatements(DB, parent.id, checked.splits),
          );
          const savedSplits = checked.splits.map((s, position) => ({
            id: `${parent.id}#${position}`,
            position,
            cents: s.cents,
            category: s.category,
            kind: s.kind,
            name: s.name,
            tags: s.tags,
          }));
          return json({ ok: true, splits: savedSplits });
        }
        if (path === "/tags") {
          const x = await r.json().catch(() => null);
          if (!isPlainObject(x)) return badRequest("Invalid JSON body");
          if (typeof x.id !== "string" || !x.id.trim())
            return badRequest("Transaction id is required");
          const parent = await DB.prepare("SELECT id FROM ledger WHERE id = ?")
            .bind(x.id)
            .first();
          if (!parent) return badRequest("Transaction not found");
          const checked = normalizeTags(x.tags);
          if (!checked.ok) return badRequest(checked.error);
          await DB.batch(
            replaceTransactionTagsStatements(DB, parent.id, checked.tags),
          );
          return json({ ok: true, tags: checked.tags });
        }
        const x = await r.json().catch(() => null);
        if (!isPlainObject(x)) return deny();
        if (path === "/revoke" && typeof x.id === "string")
          await o.revokeGrant(x.id, "owner");
        else if (typeof x.category === "string" && x.category.length <= 250) {
          if (
            path === "/budget" &&
            Number.isSafeInteger(x.cents) &&
            x.cents >= 0
          )
            await DB.prepare("INSERT OR REPLACE INTO budgets VALUES(?,?)")
              .bind(x.category, x.cents)
              .run();
          else if (
            path === "/review" &&
            ["accepted", "ignored"].includes(x.state)
          )
            await DB.prepare("INSERT OR REPLACE INTO decisions VALUES(?,?,?)")
              .bind(x.id, x.state, x.category)
              .run();
          else return deny();
        } else return deny();
        return json({ ok: true });
      }
      return deny();
    },
  };
}

const defaultHandler = createDefaultHandler();
export default {
  async fetch(r, env, ctx) {
    if (
      new URL(r.url).origin !== env.ORIGIN ||
      (r.headers.get("Origin") &&
        new URL(r.url).pathname === "/mcp" &&
        r.headers.get("Origin") !== env.ORIGIN)
    )
      return deny();
    return new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: [
        "transactions:read",
        "transactions:write",
        "offline_access",
      ],
      requiredScopes: ["transactions:write"],
      resourceMetadata: {
        resource: env.ORIGIN + "/mcp",
        authorization_servers: [env.ORIGIN],
      },
      refreshTokenIdleTTL: 2592000,
    }).fetch(r, env, ctx);
  },
};
