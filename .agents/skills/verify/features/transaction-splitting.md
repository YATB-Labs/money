---
paths:
  - schema.sql
  - domain.js
  - worker.js
  - index.html
run: node .agents/skills/verify/verify-live.mjs
---

# Transaction splitting

## Sub-features

- Split a transaction in Review or Transactions into 2 or more items with amount, category, type, optional note, and optional tags.
- Live remaining balance and exact-sum validation (client and server reject mismatched totals).
- Edit existing splits and unsplit a transaction back to its parent row.
- Budget totals and category breakdowns count split items instead of the parent without double-counting.

## How to get to it (user POV)

Open the Money dashboard, switch to **Review** or **Transactions**, and select **Split** (or **Edit splits**) on any transaction row. Switch to **Budget** to verify spending, income, and category sums after accepting a split transaction.

## Driving it with Playwright

1. Open **Review** (`button[data-tab="Review"]`) and click **Split** on a seeded transaction.
2. Enter mismatched split amounts, click **Save splits**, and assert `#split-error` renders a mismatch message while `#split-balance` has class `split-unbalanced`.
3. Enter balanced amounts with distinct categories, notes, and split tags, click **Save splits**, and assert `POST /splits` returns 200 and `.split-pill` plus `.split-item` rows appear.
4. Click **Accept**, switch to **Budget** (`button[data-tab="Budget"]`), and assert `#stats` and category rows reflect split amounts with zero double-counting.
5. Switch to **Transactions** (`button[data-tab="Transactions"]`), edit splits, then click **Unsplit** and confirm `transaction_splits` and `split_tags` rows are removed in SQLite.

## Gotchas

- SQLite disables `PRAGMA foreign_keys` by default; `replaceTransactionSplitsStatements` explicitly deletes `split_tags` before `transaction_splits` so no orphan split tags remain after editing or unsplitting.
