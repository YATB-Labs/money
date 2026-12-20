---
name: verify
description: Live end-to-end verification driver for YATB-Labs/money. Boots a local Node HTTP server wired to the real Worker HTTP handler, Streamable HTTP MCP handler, index.html UI, and SQLite initialized from schema.sql, then drives touched features with Playwright Chromium and HTTP requests while capturing screenshots, video, and DB read-backs.
---

# Verify Money

## Launch

Run the self-contained verification driver from the repository root:

```sh
node .agents/skills/verify/verify-live.mjs
```

It binds an ephemeral `127.0.0.1` port, initializes an isolated in-memory SQLite database from `schema.sql` (run twice to prove migration idempotency), serves the real `index.html`, routes owner HTTP API requests through `createDefaultHandler` (`worker.js`), and routes Streamable HTTP JSON-RPC requests to `/mcp` through `apiHandler` (`mcp.js`). It does not require Cloudflare credentials or touch production D1/KV.

Multiple instances can run side by side because every run uses an ephemeral port and an isolated in-memory database.

## Doctor

Before driving UI or MCP journeys, `verify-live.mjs` asserts:

1. `GET /session` returns HTTP 200 `{ ok: true }`.
2. `GET /data?after=0` returns HTTP 200 with seeded rows hydrated with `tags` and `splits` arrays.
3. `POST /mcp` (`initialize`) returns HTTP 200 with `result.serverInfo.name === "money"`.

## Drive

Run all touched features (transaction splitting, multi-tags, and MCP API):

```sh
node .agents/skills/verify/verify-live.mjs --out .pr-artifacts/t3-transaction-splits-multi-tags
```

The script automatically locates Playwright from `NODE_PATH` or the local npm `_npx` cache, launches headless Chromium with video recording enabled, captures a before-screenshot of `origin/main`'s `index.html`, drives the live UI through Review, Budget, Transactions, and Tags tabs, runs real HTTP JSON-RPC requests against `/mcp`, asserts SQLite DB state after every mutation, and converts the recorded WebM video to MP4 and GIF using `ffmpeg`.

## Evidence

Artifacts are written to `.pr-artifacts/<branch>/` (excluded from git via `.git/info/exclude`):

- `01-before-main.png`: `origin/main` Transactions tab before this change.
- `02-review-split-error.png`: inline split editor showing sum-mismatch validation error in Review.
- `03-review-split-saved.png`: saved split badge and indented split items in Review.
- `04-budget-no-double-count.png`: Budget totals proving split items replace the parent row without double-counting.
- `05-transactions-tags-and-splits.png`: Transactions ledger with multi-tag badges, active tag filter pills, filtered spend summary, and split items.
- `06-tags-summary.png`: Tags tab showing cross-month totals (for example `japan-2026`).
- `demo.mp4` and `demo-preview.gif`: end-to-end Playwright screen recording.
- `mcp-proof.txt`: exact Streamable HTTP MCP requests, responses, and SQLite row read-backs.

Stand-in note: local verification runs `worker.js` and `mcp.js` on Node with `node:sqlite` and a stub owner session (`OWNER_EMAIL`), without Better Auth cookies, Workers KV OAuth storage, or remote Cloudflare D1 network calls. Those platform bindings are covered separately by `auth.test.js`, `connections.test.js`, and manual `deploy.mjs --update`.

## Cleanup

`verify-live.mjs` closes the Playwright browser, closes the HTTP server, and closes SQLite inside a `finally` block while preserving all files in `--out`.

## Helpers

- [verify-live.mjs](verify-live.mjs): executable end-to-end Playwright + HTTP MCP verifier.
- [features/README.md](features/README.md): feature map index for touched surfaces.
