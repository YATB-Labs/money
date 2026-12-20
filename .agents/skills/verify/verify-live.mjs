#!/usr/bin/env node
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const root = resolve(process.cwd());
const outIdx = process.argv.indexOf("--out");
const outDir = resolve(
  outIdx >= 0 && process.argv[outIdx + 1]
    ? process.argv[outIdx + 1]
    : join(root, ".pr-artifacts", "verify-live"),
);
mkdirSync(outDir, { recursive: true });

const htmlCurrent = readFileSync(join(root, "index.html"), "utf8");
const htmlBase = execFileSync("git", ["show", "origin/main:index.html"], {
  cwd: root,
  encoding: "utf8",
});

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers")
      return { shortCircuit: true, url: "verify-stub:cloudflare-workers" };
    if (specifier.endsWith(".html"))
      return { shortCircuit: true, url: "verify-stub:index-html" };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "verify-stub:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export class WorkerEntrypoint {}",
      };
    }
    if (url === "verify-stub:index-html") {
      return {
        shortCircuit: true,
        format: "module",
        source: `export default ${JSON.stringify(htmlCurrent)};`,
      };
    }
    return nextLoad(url, context);
  },
});

const { createDefaultHandler } = await import(join(root, "worker.js"));
const { apiHandler } = await import(join(root, "mcp.js"));

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  try {
    return req("playwright");
  } catch {}
  const npxCache = join(homedir(), ".npm", "_npx");
  if (existsSync(npxCache)) {
    for (const entry of readdirSync(npxCache)) {
      const candidate = join(npxCache, entry, "node_modules", "playwright");
      if (existsSync(candidate)) return req(candidate);
    }
  }
  throw new Error("Playwright not found in node_modules or ~/.npm/_npx");
}

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(join(root, "schema.sql"), "utf8");
  // Run schema twice to prove idempotency.
  db.exec(schema);
  db.exec(schema);

  const execStmt = (sql, args) => {
    const stmt = db.prepare(sql);
    if (/^\s*SELECT\b/i.test(sql)) {
      return { success: true, results: stmt.all(...args), meta: { changes: 0 } };
    }
    const info = stmt.run(...args);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes) },
    };
  };
  const DB = {
    prepare(sql) {
      const makeBound = (args) => ({
        _sql: sql,
        _args: args,
        async all() {
          return execStmt(sql, args);
        },
        async first() {
          return db.prepare(sql).get(...args) ?? null;
        },
        async run() {
          return execStmt(sql, args);
        },
      });
      return {
        bind: (...args) => makeBound(args),
        all: () => makeBound([]).all(),
        first: () => makeBound([]).first(),
        run: () => makeBound([]).run(),
      };
    },
    async batch(ops) {
      db.exec("BEGIN");
      try {
        const out = ops.map((op) => execStmt(op._sql, op._args));
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { db, DB };
}

function seedDemoData(db) {
  const ins = db.prepare(
    "INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  const month = new Date().toLocaleDateString("sv-SE").slice(0, 7);
  const prevMonthDate = "2026-10-14";

  ins.run(
    "c001",
    `${month}-03`,
    "ANA Airlines Tokyo Flight",
    95000,
    "Sapphire Card",
    "Personal / Travel",
    "regular",
    "posted",
    "copilot",
    JSON.stringify({ name: "ANA Airlines Tokyo Flight" }),
  );
  ins.run(
    "c002",
    prevMonthDate,
    "Shinjuku Hotel Deposit",
    42000,
    "Sapphire Card",
    "Personal / Travel",
    "regular",
    "posted",
    "copilot",
    JSON.stringify({ name: "Shinjuku Hotel Deposit" }),
  );
  ins.run(
    "c003",
    `${month}-05`,
    "Acme Payroll",
    -450000,
    "Checking",
    "Income / Salary",
    "income",
    "posted",
    "copilot",
    JSON.stringify({ name: "Acme Payroll" }),
  );
  ins.run(
    "a:rev-costco",
    `${month}-10`,
    "Costco Wholesale",
    18000,
    "Sapphire Card",
    "Personal / Shopping",
    "regular",
    "posted",
    "agent:demo",
    JSON.stringify({ name: "Costco Wholesale" }),
  );

  db.prepare("INSERT OR REPLACE INTO budgets VALUES(?,?)").run(
    "Personal / Groceries",
    30000,
  );
  db.prepare("INSERT OR REPLACE INTO budgets VALUES(?,?)").run(
    "Personal / Travel",
    150000,
  );

  db.prepare("INSERT OR IGNORE INTO tags(slug) VALUES(?)").run("japan-2026");
  db.prepare(
    "INSERT OR IGNORE INTO transaction_tags(transaction_id, tag_slug) VALUES(?, ?)",
  ).run("c001", "japan-2026");
  db.prepare(
    "INSERT OR IGNORE INTO transaction_tags(transaction_id, tag_slug) VALUES(?, ?)",
  ).run("c002", "japan-2026");
}

function startServer({ DB, html }) {
  const ownerEmail = "owner@example.com";
  const defaultHandler = createDefaultHandler({
    page: html,
    getAuth: () => ({
      api: {
        async getSession() {
          return { user: { email: ownerEmail } };
        },
      },
    }),
    handleAuthRoute: async () => Response.json([]),
  });

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const origin = `http://127.0.0.1:${server.address().port}`;
      const url = origin + req.url;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const request = new Request(url, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
      });
      const env = {
        DB,
        OWNER_EMAIL: ownerEmail,
        ORIGIN: origin,
        OAUTH_PROVIDER: {
          async listUserGrants() {
            return { items: [], cursor: undefined };
          },
        },
      };
      let response;
      if (new URL(url).pathname === "/mcp") {
        const scopeHeader = headers.get("x-test-scope") || "transactions:write";
        response = await apiHandler.fetch(request, env, {
          auth: { scope: scopeHeader.split(","), clientId: "verify-client" },
        });
      } else {
        response = await defaultHandler.fetch(request, env);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      const buf = Buffer.from(await response.arrayBuffer());
      res.end(buf);
    } catch (err) {
      console.error("Server error on", req.method, req.url, err);
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(err));
    }
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      resolveStart({
        server,
        origin: `http://127.0.0.1:${server.address().port}`,
      });
    });
  });
}

async function runMcpProof(origin, db) {
  const log = [];
  const callMcp = async (payload, scope = "transactions:write") => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-scope": scope,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    log.push(
      `>>> POST /mcp [scope=${scope}] ${payload.method}${payload.params?.name ? " " + payload.params.name : ""}`,
    );
    log.push(`<<< HTTP ${res.status}: ${JSON.stringify(json)}`);
    return { status: res.status, json };
  };

  // Doctor check: initialize
  const init = await callMcp({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, "money");

  // List tools for write and read-only scopes
  const writeTools = await callMcp({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.deepEqual(
    writeTools.json.result.tools.map((t) => t.name),
    [
      "submit_transactions",
      "list_transactions",
      "update_transactions",
      "split_transaction",
      "list_tags",
    ],
  );
  const readTools = await callMcp(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    "transactions:read",
  );
  assert.deepEqual(
    readTools.json.result.tools.map((t) => t.name),
    ["list_transactions", "list_tags"],
  );

  // Submit transaction with tags and verify dedup preserves original tags
  const month = new Date().toLocaleDateString("sv-SE").slice(0, 7);
  const sub1 = await callMcp({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "submit_transactions",
      arguments: {
        transactions: [
          {
            transaction_id: "mcp-kyoto-1",
            account: "Sapphire 4242",
            date: `${month}-12`,
            name: "Kyoto Ryokan & Kaiseki",
            amount_cents: 32000,
            category: "Personal / Travel",
            type: "regular",
            tags: ["Japan 2026", "Lodging"],
          },
        ],
      },
    },
  });
  assert.equal(sub1.json.result.structuredContent.inserted, 1);

  const subDup = await callMcp({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "submit_transactions",
      arguments: {
        transactions: [
          {
            transaction_id: "mcp-kyoto-1",
            account: "Sapphire 4242",
            date: `${month}-12`,
            name: "Mutated Name",
            amount_cents: 100,
            category: "Other",
            type: "regular",
            tags: ["should-not-apply"],
          },
        ],
      },
    },
  });
  assert.equal(subDup.json.result.structuredContent.duplicates, 1);

  // Split validation error (sum mismatch)
  const badSplit = await callMcp({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "split_transaction",
      arguments: {
        transaction_id: "mcp-kyoto-1",
        splits: [
          { amount_cents: 20000, category: "Personal / Travel" },
          { amount_cents: 10000, category: "Personal / Dining" },
        ],
      },
    },
  });
  assert.equal(badSplit.json.error.code, -32602);
  assert.match(badSplit.json.error.message, /30000.*32000/);

  // Valid split with split-level tags
  const goodSplit = await callMcp({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "split_transaction",
      arguments: {
        transaction_id: "mcp-kyoto-1",
        splits: [
          {
            amount_cents: 24000,
            category: "Personal / Travel",
            name: "Ryokan room",
            tags: ["japan-2026"],
          },
          {
            amount_cents: 8000,
            category: "Personal / Dining",
            name: "Kaiseki dinner",
            tags: ["food-tour"],
          },
        ],
      },
    },
  });
  assert.equal(goodSplit.json.result.structuredContent.split_count, 2);

  // Filter list_transactions by split tag + parent tag
  const filtered = await callMcp({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: {
      name: "list_transactions",
      arguments: { tags: ["japan-2026", "food-tour"] },
    },
  });
  assert.equal(filtered.json.result.structuredContent.count, 1);
  assert.equal(
    filtered.json.result.structuredContent.transactions[0].splits.length,
    2,
  );

  // Read-only list_tags checks non-double-counted spend across c001 (95000) + c002 (42000) + mcp-kyoto-1 (32000)
  const tagsSummary = await callMcp(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "list_tags", arguments: {} },
    },
    "transactions:read",
  );
  const japanTag = tagsSummary.json.result.structuredContent.tags.find(
    (t) => t.tag === "japan-2026",
  );
  assert.deepEqual(japanTag, {
    tag: "japan-2026",
    transaction_count: 3,
    total_spend_cents: 95000 + 42000 + 32000,
  });
  const foodTag = tagsSummary.json.result.structuredContent.tags.find(
    (t) => t.tag === "food-tour",
  );
  assert.deepEqual(foodTag, {
    tag: "food-tour",
    transaction_count: 1,
    total_spend_cents: 8000,
  });

  // Unsplit via MCP and verify SQLite has 0 orphan split_tags
  const unsplitRes = await callMcp({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "split_transaction",
      arguments: { transaction_id: "mcp-kyoto-1", unsplit: true },
    },
  });
  assert.equal(unsplitRes.json.result.structuredContent.unsplit, true);
  const orphanSplits = db
    .prepare(
      "SELECT COUNT(*) AS c FROM transaction_splits WHERE transaction_id = 'a:mcp-kyoto-1'",
    )
    .get().c;
  const orphanSplitTags = db
    .prepare(
      "SELECT COUNT(*) AS c FROM split_tags WHERE split_id LIKE 'a:mcp-kyoto-1#%'",
    )
    .get().c;
  assert.equal(orphanSplits, 0);
  assert.equal(orphanSplitTags, 0);
  log.push(
    `SQLite read-back after MCP unsplit: transaction_splits=${orphanSplits}, split_tags=${orphanSplitTags}`,
  );

  // Clean up mcp-kyoto-1 so the UI screenshots start with crisp demo data
  db.prepare(
    "DELETE FROM transaction_tags WHERE transaction_id = 'a:mcp-kyoto-1'",
  ).run();
  db.prepare("DELETE FROM ledger WHERE id = 'a:mcp-kyoto-1'").run();

  writeFileSync(join(outDir, "mcp-proof.txt"), log.join("\n") + "\n");
}

const { db, DB } = makeDb();
seedDemoData(db);

let baseSrv;
let curSrv;
let browser;
try {
  const { chromium } = loadPlaywright();

  // 1. Before screenshot from origin/main
  baseSrv = await startServer({ DB, html: htmlBase });
  browser = await chromium.launch();
  const basePage = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  basePage.on("pageerror", (e) => console.error("Base pageerror:", e));
  await basePage.goto(baseSrv.origin, { waitUntil: "load" });
  await basePage.waitForSelector('button[data-tab="Transactions"]');
  await basePage.click('button[data-tab="Transactions"]');
  await basePage.waitForTimeout(250);
  await basePage.screenshot({
    path: join(outDir, "01-before-main.png"),
    fullPage: true,
  });
  await basePage.close();
  baseSrv.server.close();
  baseSrv = null;

  // 2. Current branch live server + doctor + MCP proof + UI Playwright video recording
  curSrv = await startServer({ DB, html: htmlCurrent });
  const sessionRes = await fetch(`${curSrv.origin}/session`);
  assert.equal(sessionRes.status, 200);
  const dataRes = await fetch(`${curSrv.origin}/data?after=0`);
  assert.equal(dataRes.status, 200);
  const initialRows = await dataRes.json();
  assert.ok(initialRows.every((r) => Array.isArray(r.tags) && Array.isArray(r.splits)));

  await runMcpProof(curSrv.origin, db);

  const context = await browser.newContext({
    viewport: { width: 1200, height: 860 },
    recordVideo: { dir: outDir, size: { width: 1200, height: 860 } },
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("Page error:", e));
  const video = page.video();

  await page.goto(curSrv.origin, { waitUntil: "load" });
  await page.waitForSelector('button[data-tab="Review"]');

  // Open Review queue -> Split Costco ($180.00)
  await page.click('button[data-tab="Review"]');
  await page.waitForSelector(".tx");
  await page.click('button:has-text("Split")');
  await page.waitForSelector(".split-editor");

  // Trigger sum mismatch validation error (edge/error state)
  const amtInputs = page.locator(".split-amt");
  await amtInputs.nth(0).fill("100.00");
  await amtInputs.nth(1).fill("50.00");
  await page.click('button:has-text("Save splits")');
  await page.waitForSelector("#split-error:not(:empty)");
  const errText = await page.textContent("#split-error");
  assert.match(errText, /180\.00/);
  await page.screenshot({
    path: join(outDir, "02-review-split-error.png"),
    fullPage: true,
  });

  // Fix split amounts to sum to $180.00 across 2 categories + split tag
  await amtInputs.nth(0).fill("120.00");
  await page.locator(".split-cat").nth(0).fill("Personal / Groceries");
  await page.locator(".split-name").nth(0).fill("Pantry & produce");
  await amtInputs.nth(1).fill("60.00");
  await page.locator(".split-cat").nth(1).fill("Business / Supplies");
  await page.locator(".split-name").nth(1).fill("Office coffee");
  await page.locator(".split-tags").nth(1).fill("tax-deductible");
  await page.click('button:has-text("Save splits")');
  await page.waitForSelector(".split-pill");
  await page.waitForTimeout(250);
  await page.screenshot({
    path: join(outDir, "03-review-split-saved.png"),
    fullPage: true,
  });

  // Accept the split transaction in Review, then verify Budget has zero double-counting
  await page.click('button:has-text("Accept")');
  await page.waitForTimeout(250);
  await page.click('button[data-tab="Budget"]');
  await page.waitForSelector("#stats");
  await page.waitForTimeout(250);
  const budgetText = await page.textContent("#body");
  // Spending must be $950 (ANA flight) + $120 (Groceries split) + $60 (Supplies split) = $1,130.00 (NOT $1,310.00!)
  assert.ok(budgetText.includes("$1,130.00"), `Expected $1,130.00 in Budget, got: ${budgetText}`);
  assert.ok(budgetText.includes("Personal / Groceries"));
  assert.ok(budgetText.includes("Business / Supplies"));
  assert.ok(!budgetText.includes("Personal / Shopping"));
  await page.screenshot({
    path: join(outDir, "04-budget-no-double-count.png"),
    fullPage: true,
  });

  // Transactions tab: add multiple tags, filter by tags, verify filtered spend summary
  await page.click('button[data-tab="Transactions"]');
  await page.waitForSelector(".tx");
  const anaRow = page.locator(".tx", { hasText: "ANA Airlines Tokyo Flight" });
  await anaRow.locator('button:has-text("+ Tag")').click();
  await page.fill("#tag-input", "Work Trip, Reimbursable");
  await page.click('.tag-editor button:has-text("Add")');
  await page.waitForTimeout(250);
  await page.click('button.filter-pill[data-tag="japan-2026"]');
  await page.waitForSelector(".tag-summary");
  await page.waitForTimeout(250);
  await page.screenshot({
    path: join(outDir, "05-transactions-tags-and-splits.png"),
    fullPage: true,
  });

  // Tags tab: verify cross-month total for japan-2026 ($950 + $420 = $1,370.00)
  await page.click('button[data-tab="Tags"]');
  await page.waitForTimeout(250);
  const tagsBody = await page.textContent("#body");
  assert.ok(tagsBody.includes("japan-2026"));
  assert.ok(tagsBody.includes("$1,370.00"), `Expected $1,370.00 in Tags tab, got: ${tagsBody}`);
  assert.ok(tagsBody.includes("tax-deductible"));
  assert.ok(tagsBody.includes("$60.00"));
  await page.screenshot({
    path: join(outDir, "06-tags-summary.png"),
    fullPage: true,
  });

  // Also test ledger unsplit flow in Transactions tab and read back SQLite state
  await page.click('button[data-tab="Transactions"]');
  await page.click('button:has-text("Clear tags")');
  const costcoRow = page.locator(".tx", { hasText: "Costco Wholesale" });
  await costcoRow.locator('button:has-text("Edit splits")').click();
  await page.click('button:has-text("Unsplit")');
  await page.waitForTimeout(250);
  const remainingSplits = db
    .prepare(
      "SELECT COUNT(*) AS c FROM transaction_splits WHERE transaction_id = 'a:rev-costco'",
    )
    .get().c;
  assert.equal(remainingSplits, 0);

  await context.close();
  const webmPath = await video.path();
  const mp4Path = join(outDir, "demo.mp4");
  const gifPath = join(outDir, "demo-preview.gif");
  execFileSync("ffmpeg", [
    "-y",
    "-i",
    webmPath,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    mp4Path,
  ], { stdio: "ignore" });
  execFileSync("ffmpeg", [
    "-y",
    "-i",
    mp4Path,
    "-vf",
    "fps=10,scale=900:-1:flags=lanczos",
    gifPath,
  ], { stdio: "ignore" });

  console.log("VERIFICATION PASSED. Artifacts written to:", outDir);
} finally {
  if (browser) await browser.close();
  if (baseSrv) baseSrv.server.close();
  if (curSrv) curSrv.server.close();
  db.close();
}
