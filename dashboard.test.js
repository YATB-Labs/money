import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

const indexScript = readFileSync("index.html", "utf8")
  .split("<script>")[1]
  .split("</script>")[0];

function createDashboard({ fetchImpl } = {}) {
  const elements = {};
  const document = {
    getElementById(id) {
      return (elements[id] ??= { value: "", textContent: "", className: "" });
    },
  };
  const app = vm.createContext({
    document,
    window: {},
    location: { origin: "https://example.com", host: "example.com" },
    fetch: fetchImpl,
  });
  vm.runInContext(indexScript, app);
  return { app, elements, run: (code) => vm.runInContext(code, app) };
}

test("render views, escape payees and exclude pending and unreviewed spending", () => {
  const { elements, run } = createDashboard();
  run(`
    prefs = {budgets:[], views:[], grants:[]};
    $("month").value = "2026-01";
    const row = {day:"2026-01-01",name:"<script>",account:"Card",kind:"regular",category:"Home",source:"copilot",raw:"{}",status:"posted",cents:1234};
    rows = [row, {...row,source:"agent:test"}, {...row,status:"pending"}];
    render()
  `);
  assert.match(elements.body.innerHTML, /\$12\.34/);
  assert.doesNotMatch(elements.body.innerHTML, /\$24\.68/);
  for (const view of ["Transactions", "Tags", "Review", "Snapshots", "Agents"]) {
    run("tab=" + JSON.stringify(view) + ";render()");
    assert.ok(elements.body.innerHTML.includes(view));
    assert.ok(!elements.body.innerHTML.includes("<script>"));
  }
});

test("budget tab counts split items without double-counting and separates transfers and income", () => {
  const { elements, run } = createDashboard();
  run(`
    prefs = {budgets:[{category:"Groceries", cents:10000}], views:[]};
    $("month").value = "2026-01";
    rows = [
      {
        id: "t1",
        day: "2026-01-05",
        name: "Superstore",
        account: "Card",
        kind: "regular",
        category: "Shopping",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 10000,
        tags: [],
        splits: [
          { id: "s1", position: 0, cents: 6000, category: "Groceries", kind: "regular", name: "Food", tags: [] },
          { id: "s2", position: 1, cents: 2500, category: "Home", kind: "regular", name: "Supplies", tags: [] },
          { id: "s3", position: 2, cents: 1500, category: "Transfer", kind: "internal transfer", name: "Payback", tags: [] }
        ]
      },
      {
        id: "t2",
        day: "2026-01-06",
        name: "Mixed credit",
        account: "Card",
        kind: "regular",
        category: "Refund",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: -5000,
        tags: [],
        splits: [
          { id: "s4", position: 0, cents: -3000, category: "Bonus", kind: "income", name: "Cashback", tags: [] },
          { id: "s5", position: 1, cents: -2000, category: "Groceries", kind: "regular", name: "Return", tags: [] }
        ]
      },
      {
        id: "t3",
        day: "2026-01-07",
        name: "Cafe",
        account: "Card",
        kind: "regular",
        category: "Coffee",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 1500
      }
    ];
    tab = "Budget";
    render();
  `);
  const html = elements.body.innerHTML;
  assert.match(html, /Income<\/small>\$30\.00/);
  assert.match(html, /Spending<\/small>\$80\.00/);
  assert.match(html, /Net<\/small>-\$50\.00/);
  assert.match(html, /<b>Groceries<\/b><small>\$40\.00/);
  assert.match(html, /<b>Home<\/b><small>\$25\.00/);
  assert.match(html, /<b>Coffee<\/b><small>\$15\.00/);
  assert.doesNotMatch(html, /<b>Shopping<\/b>/);
  assert.doesNotMatch(html, /<b>Transfer<\/b>/);
});

test("transactions, review, and agents tabs escape split and tag fields and list new MCP tools", () => {
  const { elements, run } = createDashboard();
  run(`
    prefs = {budgets:[], views:[]};
    $("month").value = "2026-01";
    const xss = '<script>alert("x")<\\/script>';
    rows = [
      {
        id: "a1",
        day: "2026-01-10",
        name: xss,
        account: "Card",
        kind: "regular",
        category: xss,
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 5000,
        tags: [xss],
        splits: [
          { id: "sa1", position: 0, cents: 3000, category: xss, kind: "regular", name: xss, tags: [xss] },
          { id: "sa2", position: 1, cents: 2000, category: "Home", kind: "internal transfer", name: "Note", tags: [] }
        ]
      },
      {
        id: "a2",
        day: "2026-01-11",
        name: "Review " + xss,
        account: "Card",
        kind: "regular",
        category: "Dining",
        source: "agent:bot",
        raw: "{}",
        status: "posted",
        cents: 4000,
        tags: [xss],
        splits: [
          { id: "sb1", position: 0, cents: 2000, category: xss, kind: "regular", name: xss, tags: [xss] },
          { id: "sb2", position: 1, cents: 2000, category: "Dining", kind: "regular", name: "", tags: [] }
        ]
      }
    ];
  `);
  for (const view of ["Transactions", "Review"]) {
    run(`tab = ${JSON.stringify(view)}; render();`);
    const html = elements.body.innerHTML;
    assert.ok(!html.includes("<script>"));
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /Split \(2\)/);
  }
  run('tab = "Agents"; connections = []; render();');
  assert.match(elements.body.innerHTML, /split_transaction/);
  assert.match(elements.body.innerHTML, /list_tags/);
});

test("inline split editor computes live balance, validates sum, saves, handles API errors, and unsplits", async () => {
  const calls = [];
  let nextResponse = null;
  const { elements, run } = createDashboard({
    fetchImpl: async (path, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ path, body });
      if (nextResponse) {
        const res = nextResponse;
        nextResponse = null;
        return res;
      }
      if (path === "/splits") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            splits: body.unsplit
              ? []
              : body.splits.map((s, idx) => ({
                  id: "sp-" + idx,
                  position: idx,
                  ...s,
                })),
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
    },
  });
  run(`
    prefs = {budgets:[], views:[]};
    $("month").value = "2026-01";
    rows = [
      {
        id: "tx-1",
        day: "2026-01-12",
        name: "Big Box",
        account: "Card",
        kind: "regular",
        category: "Shopping",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 10001,
        tags: [],
        splits: []
      }
    ];
    tab = "Transactions";
    render();
    openSplitEditor(0);
  `);
  assert.equal(run("parseDollarsToCents('19.99')"), 1999);
  assert.equal(run("parseDollarsToCents('-5.5')"), -550);
  assert.equal(run("parseDollarsToCents('-0')"), 0);
  assert.equal(run("parseDollarsToCents('12.345')"), null);
  assert.match(elements.body.innerHTML, /Parent total: <b>\$100\.01<\/b>/);
  assert.match(elements.body.innerHTML, /Remaining: \$0\.00/);

  // Typing updates balance DOM element directly without full re-render
  const htmlBeforeType = elements.body.innerHTML;
  run('updateSplitField(0, "amount", "70.00")');
  assert.equal(elements.body.innerHTML, htmlBeforeType);
  assert.equal(elements["split-balance"].textContent, "Remaining: -$19.99");
  assert.equal(elements["split-balance"].className, "split-unbalanced");

  // Unbalanced save is rejected client-side without calling fetch
  await run("saveSplits()");
  assert.equal(calls.length, 0);
  assert.match(elements.body.innerHTML, /Split amounts must equal \$100\.01/);

  // Add a 3rd row pre-filled with remaining cents, then configure valid 3-way split
  run("addSplitRow()");
  assert.equal(run("splitDraft.items.length"), 3);
  assert.equal(run("splitDraft.items[2].amount"), "-19.99");
  run(`
    updateSplitField(0, "amount", "60.00");
    updateSplitField(0, "category", "Groceries");
    updateSplitField(0, "name", "Produce");
    updateSplitField(0, "tags", "Japan 2026, Trip!");
    updateSplitField(1, "amount", "25.01");
    updateSplitField(1, "category", "Home");
    updateSplitField(2, "amount", "15.00");
    updateSplitField(2, "category", "Transfer");
    updateSplitField(2, "kind", "internal transfer");
  `);

  // Verify backend 400 error message is surfaced cleanly
  nextResponse = {
    ok: false,
    status: 400,
    json: async () => ({ error: "Split validation failed on server" }),
  };
  await run("saveSplits()");
  assert.equal(calls.length, 1);
  assert.match(elements.body.innerHTML, /Split validation failed on server/);

  // Now succeed
  await run("saveSplits()");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, "/splits");
  assert.deepEqual(calls[1].body, {
    id: "tx-1",
    splits: [
      {
        cents: 6000,
        category: "Groceries",
        kind: "regular",
        name: "Produce",
        tags: ["japan-2026", "trip"],
      },
      {
        cents: 2501,
        category: "Home",
        kind: "regular",
        name: "",
        tags: [],
      },
      {
        cents: 1500,
        category: "Transfer",
        kind: "internal transfer",
        name: "",
        tags: [],
      },
    ],
  });
  assert.match(elements.body.innerHTML, /Split \(3\)/);
  assert.match(elements.body.innerHTML, /Edit splits/);
  assert.match(elements.body.innerHTML, /Produce/);
  assert.match(elements.body.innerHTML, /japan-2026/);

  // Re-open in edit mode and unsplit
  run("openSplitEditor(0)");
  assert.match(elements.body.innerHTML, /Unsplit/);
  await run("unsplitRow()");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], {
    path: "/splits",
    body: { id: "tx-1", unsplit: true },
  });
  assert.equal(run("rows[0].splits.length"), 0);
  assert.doesNotMatch(elements.body.innerHTML, /Split \(3\)/);
});

test("multi-tags add, remove, filter Transactions by 1 and 2 tags, and summarize accurately in Tags tab", async () => {
  const tagCalls = [];
  const { elements, run } = createDashboard({
    fetchImpl: async (path, options) => {
      const body = JSON.parse(options.body);
      if (path === "/tags") {
        tagCalls.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, tags: [...body.tags].sort() }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
    },
  });
  run(`
    prefs = {budgets:[], views:[]};
    $("month").value = "";
    rows = [
      {
        id: "tx-1",
        day: "2026-01-15",
        name: "Tokyo Department Store",
        account: "Card",
        kind: "regular",
        category: "Shopping",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 10000,
        tags: [],
        splits: [
          { id: "s1", position: 0, cents: 6000, category: "Lodging", kind: "regular", name: "Hotel deposit", tags: ["hotel"] },
          { id: "s2", position: 1, cents: 4000, category: "Dining", kind: "regular", name: "Ramen", tags: [] }
        ]
      },
      {
        id: "tx-2",
        day: "2026-02-02",
        name: "Airline",
        account: "Card",
        kind: "regular",
        category: "Travel",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 5000,
        tags: ["flight", "japan-2026"],
        splits: []
      },
      {
        id: "tx-3",
        day: "2026-01-20",
        name: "Coffee Shop",
        account: "Card",
        kind: "regular",
        category: "Coffee",
        source: "copilot",
        raw: "{}",
        status: "posted",
        cents: 3000,
        tags: ["coffee"],
        splits: []
      },
      {
        id: "tx-review",
        day: "2026-01-22",
        name: "Unreviewed Rail",
        account: "Card",
        kind: "regular",
        category: "Transit",
        source: "agent:bot",
        raw: "{}",
        status: "posted",
        cents: 2000,
        tags: ["japan-2026"],
        splits: []
      },
      {
        id: "tx-ignored",
        day: "2026-01-23",
        name: "Ignored Dup",
        account: "Card",
        kind: "regular",
        category: "Travel",
        source: "agent:bot",
        state: "ignored",
        raw: "{}",
        status: "posted",
        cents: 9900,
        tags: ["japan-2026"],
        splits: []
      },
      {
        id: "tx-pending",
        day: "2026-01-24",
        name: "Pending Charge",
        account: "Card",
        kind: "regular",
        category: "Travel",
        source: "copilot",
        raw: "{}",
        status: "pending",
        cents: 4500,
        tags: ["japan-2026"],
        splits: []
      },
      {
        id: "tx-excluded",
        day: "2026-01-25",
        name: "Excluded Expense",
        account: "Card",
        kind: "regular",
        category: "Travel",
        source: "copilot",
        raw: '{"excluded":"true"}',
        status: "posted",
        cents: 8800,
        tags: ["japan-2026"],
        splits: []
      }
    ];
    tab = "Transactions";
    render();
  `);

  // Add normalized tags via inline editor, then remove one
  run('toggleTagEditor(0); tagDraft.value = "Japan 2026, Temp Tag";');
  await run("addTags(0)");
  assert.deepEqual(tagCalls[0], { id: "tx-1", tags: ["japan-2026", "temp-tag"] });
  await run('removeTag(0, "temp-tag")');
  assert.deepEqual(tagCalls[1], { id: "tx-1", tags: ["japan-2026"] });

  // Filter by 1 tag across all dates: non-double-counted regular spend = $100 + $50 = $150
  run('toggleTagFilter("japan-2026")');
  assert.match(elements.body.innerHTML, /Tokyo Department Store/);
  assert.match(elements.body.innerHTML, /Airline/);
  assert.doesNotMatch(elements.body.innerHTML, /Coffee Shop/);
  assert.match(elements.body.innerHTML, /Posted regular spend: <b>\$150\.00<\/b>/);

  // Filter by 2 tags (AND filter including split-level tag "hotel"): only tx-1, spend = $60.00
  run('toggleTagFilter("hotel")');
  assert.match(elements.body.innerHTML, /1 transaction/);
  assert.match(elements.body.innerHTML, /Tokyo Department Store/);
  assert.doesNotMatch(elements.body.innerHTML, /Airline/);
  assert.match(elements.body.innerHTML, /Posted regular spend: <b>\$60\.00<\/b>/);

  // Clear tags restores unfiltered list
  run("clearTagFilter()");
  assert.match(elements.body.innerHTML, /Coffee Shop/);

  // Tags tab defaults to All dates and accurately summarizes without double-counting
  run('chooseTab("Tags")');
  const allDatesHtml = elements.body.innerHTML;
  assert.match(allDatesHtml, /japan-2026<\/a><\/b><small>2 transactions · 1 in review<\/small><\/div><b>\$150\.00<\/b>/);
  assert.match(allDatesHtml, /hotel<\/a><\/b><small>1 transaction<\/small><\/div><b>\$60\.00<\/b>/);
  assert.match(allDatesHtml, /flight<\/a><\/b><small>1 transaction<\/small><\/div><b>\$50\.00<\/b>/);
  assert.match(allDatesHtml, /coffee<\/a><\/b><small>1 transaction<\/small><\/div><b>\$30\.00<\/b>/);

  // Switch Tags tab to Selected month (2026-01): Feb flight excluded
  run('$("month").value = "2026-01"; setTagScope("month");');
  const janHtml = elements.body.innerHTML;
  assert.match(janHtml, /japan-2026<\/a><\/b><small>1 transaction · 1 in review<\/small><\/div><b>\$100\.00<\/b>/);
  assert.doesNotMatch(janHtml, />flight<\/a>/);

  // Clicking View transactions from All dates switches to Transactions filtered across all dates
  run('setTagScope("all"); viewTagTransactions("japan-2026");');
  assert.equal(run("tab"), "Transactions");
  assert.equal(elements.month.value, "");
  assert.match(elements.body.innerHTML, /Filtered by <b>japan-2026<\/b>/);
  assert.match(elements.body.innerHTML, /Airline/);
});
