---
paths:
  - schema.sql
  - domain.js
  - mcp.js
  - worker.js
run: node .agents/skills/verify/verify-live.mjs
---

# MCP API

## Sub-features

- `submit_transactions` accepts optional `tags`, normalizes slugs, and preserves duplicate idempotency without mutating existing rows or tags.
- `update_transactions` accepts optional `tags` with atomic review-queue protection.
- `split_transaction` splits, edits, and unsplits review-queue transactions with exact-sum validation and protection for reviewed/imported rows.
- `list_transactions` returns `tags` and `splits` and filters by `tag` and `tags` (AND semantics across transaction and split tags).
- `list_tags` returns active tags with distinct transaction counts and non-double-counted regular spend (read-only and write scopes).

## How to get to it (user POV)

Connect an MCP client over Streamable HTTP to `/mcp` with `transactions:write` (all 5 tools) or `transactions:read` (`list_transactions` and `list_tags`).

## Driving it with HTTP

1. Send `POST /mcp` with JSON-RPC `initialize` and `tools/list` under both write and read-only scopes.
2. Call `submit_transactions` with `tags`, then replay the same `transaction_id` with different tags and verify `duplicates: 1` and unchanged tags.
3. Call `split_transaction` with a mismatched sum (assert `-32602`), then a valid 2-way split with split tags, then `list_transactions` filtered by `tag` and `tags`, then `list_tags`, then `split_transaction` with `unsplit: true`.
4. Read back SQLite `transaction_splits`, `split_tags`, and `transaction_tags` rows directly to confirm zero orphaned rows.

## Gotchas

- Existing `transactions:write` clients gain `split_transaction` and `list_tags` without re-authorization because OAuth scopes remain `transactions:read` and `transactions:write`.
