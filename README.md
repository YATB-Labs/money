# Money

A single-owner USD budgeting dashboard with a scoped MCP server. Better Auth restricts the dashboard to one configured email with password and optional passkeys. Cloudflare D1 holds the ledger, decisions, monthly limits and optional snapshots. Workers KV holds OAuth state. No bank SDK, Plaid credentials, background polling, analytics or external frontend resources are required.

## Self-host

1. Use Node 22.23+ and a Cloudflare account with workers.dev enabled. Create a dedicated empty D1 database and a dedicated KV namespace. Only give trusted administrators access to this account. D1 contains plaintext financial records accessible to those administrators.
2. Run `npm ci && npm test && npm run build`.
3. Run `openssl rand -hex 32` twice to generate independent AUTH_SECRET and INVITATION values. Keep both private. Use a private environment file outside the repository with mode 600. Set CF_ACCOUNT_ID, CF_API_TOKEN, DB_ID, KV_ID, WORKER_NAME, OWNER_EMAIL, AUTH_SECRET and INVITATION. The temporary deployment token needs Workers Scripts edit and D1 edit on this account. Use a new Worker name. Never share credentials with an agent.
4. Run `node --env-file=/absolute/path/to/private.env deploy.mjs`. This initializes the schema, binds resources and enables the workers.dev endpoint. Open the printed address and choose First-time setup. Enter the configured email, a unique password of at least 14 characters and the invitation. This uses possession of the invitation to establish ownership, without email delivery. Registration closes once the account exists. An existing installation upgrading from key authentication must also complete this step. The sign-in page and OAuth discovery are public. In Account security, register a passkey on a compatible browser and keep a backup in a password manager. There is no email reset service. For updates, rebuild and run `node --env-file=/absolute/path/to/private.env deploy.mjs --update`. That command applies `schema.sql` and `auth.sql` idempotently against D1 before uploading the Worker. Keep the same secrets and email on subsequent deployments. Separately revoke unwanted OAuth grants in Agents.
5. Optional initial migration only. Run `python3 import.py /path/to/transactions.csv /private/path/import.sql` using the lowercase Copilot Money CSV headers. Import this sensitive SQL file into the empty initialized D1 ledger through D1 SQL import. Never combine multiple CSVs using these row-number IDs. Compare counts and totals before switching. Pending rows are historical snapshots and do not automatically settle.

## Splitting and tags

Split any transaction in **Transactions** or **Review** into two or more items with their own amounts, categories, types, notes, and tags. Split amounts must sum to the parent transaction total, and you can unsplit a transaction back to its parent row at any time. **Budget** and **Tags** totals count split items instead of the parent row, so spending and income are never double-counted.

Add or remove lowercase slug tags (such as `japan-2026`) on transactions or individual split items. In **Transactions**, click tag pills to apply an AND filter across both transaction-level and split-level tags and view the matching posted regular spend. Open **Tags** to see transaction counts and posted regular spend per tag across all dates or a selected month, then select a tag to jump straight to its transactions.

## Connect an agent

Add the printed HTTPS URL with /mcp appended as a remote Streamable HTTP server. Use a client supporting dynamic registration, OAuth authorization code with S256 PKCE and the `transactions:write` scope (or `transactions:read` for read-only access). Check the callback and client ID on your own domain before approving access. `transactions:write` authorizes `submit_transactions`, `list_transactions`, `update_transactions` (review-queue items only; owner-approved edits stay protected), `split_transaction`, and `list_tags`. `transactions:read` authorizes `list_transactions` and `list_tags`. Agents can pass `tags` in `submit_transactions` and `update_transactions`, filter by `tag` or `tags` in `list_transactions`, split or unsplit transactions with `split_transaction`, and inspect tag summaries with `list_tags`. The operator controls scheduling and bank access separately through an agent with both integration capabilities. Availability, fees and background permissions depend on that provider. Grant lists and revocation can take time to propagate. Reload to refresh. The idle refresh lifetime is 30 days.

Suggested agent instruction

> Each morning, fetch newly posted USD transactions since your last successful run with a three-day overlap. Use submit_transactions in batches of up to 50. Preserve stable provider IDs, use account nicknames, and categorize each item. Never include account numbers, credentials or bank tokens. Report errors and advance the checkpoint only after success. Do not infer a successful write from a failed tool call.

Example arguments

```json
{"transactions":[{"transaction_id":"demo-001","account":"Daily card","date":"2026-01-02","name":"Market","amount_cents":2315,"category":"Groceries","type":"regular","tags":["weekly-shop"]}]}
```

Spending is positive, inflows negative. Types are regular, income and internal transfer. Reusing an ID leaves the first submission unchanged. Different connections may assign different IDs. Review flags same-day equal amounts for inspection. Accept or ignore submissions before they affect monthly totals. Edits preserve raw source data. Corrections, removals and pending-to-posted links are not synchronized. Use a consistent category spelling for monthly limits. Clear the month filter for all dates. Export all data downloads financial rows, decisions, snapshots and budgets as private JSON. It excludes authentication state. Use D1 exports for database restoration. They contain authentication records and must be treated as secrets.

## Operations

Check Cloudflare usage and configure request limits for your deployment, especially public OAuth registration. Keep backups outside the repository. npm test uses an in-memory SQLite database. The deploy helper targets workers.dev only. MIT licensed.
