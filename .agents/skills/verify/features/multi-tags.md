---
paths:
  - schema.sql
  - domain.js
  - worker.js
  - index.html
run: node .agents/skills/verify/verify-live.mjs
---

# Multi-tags

## Sub-features

- Add and remove multiple normalized slug tags (for example `japan-2026`) on any transaction in Review or Transactions.
- Filter **Transactions** by one or more tags (AND semantics across transaction-level and split-level tags) with a live posted regular spend summary.
- View per-tag transaction counts and total regular spend across all dates or the selected month in the **Tags** tab, and click through to filtered **Transactions**.

## How to get to it (user POV)

In **Transactions** or **Review**, click **+ Tag** on a transaction row, enter one or more tag names, and click **Add** (or press Enter). Click `×` on a tag pill to remove it. Click tag filter pills above **Transactions** to filter, or open the **Tags** tab to review totals across dates.

## Driving it with Playwright

1. In **Transactions**, click **+ Tag** on a transaction, enter `Japan 2026, work_trip`, and click **Add**.
2. Assert `POST /tags` normalizes them to `japan-2026` and `work-trip` and renders both `.pill` badges.
3. Click filter pills (`button.filter-pill[data-tag="japan-2026"]`) and assert `.tag-summary` shows the exact non-double-counted posted regular spend.
4. Open **Tags** (`button[data-tab="Tags"]`), assert `japan-2026` totals include transactions across multiple months and count split items without double-counting, then click **View transactions**.
5. Remove a tag via `.pill-x` and assert SQLite `transaction_tags` reflects the removal.

## Gotchas

- Vacation tags often span months, so the **Tags** tab defaults to **All dates** and clears the month filter when clicking through to **Transactions**.
