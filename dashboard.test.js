import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

test("render views, escape payees and exclude pending and unreviewed spending", () => {
  const elements = {};
  const document = {
    getElementById(id) {
      return (elements[id] ??= { value: "" });
    },
  };
  const script = readFileSync("index.html", "utf8").split("<script>")[1].split("</script>")[0];
  const app = vm.createContext({document, window:{}, location:{origin:"https://example.com"}});
  vm.runInContext(script, app);
  vm.runInContext(`
    prefs = {budgets:[], views:[], grants:[]};
    $("month").value = "2026-01";
    const row = {day:"2026-01-01",name:"<script>",account:"Card",kind:"regular",category:"Home",source:"copilot",raw:"{}",status:"posted",cents:1234};
    rows = [row, {...row,source:"agent:test"}, {...row,status:"pending"}];
    render()
  `, app);
  assert.match(elements.body.innerHTML, /\$12\.34/);
  assert.doesNotMatch(elements.body.innerHTML, /\$24\.68/);
  for(const view of ["Transactions","Review","Snapshots","Agents"]){
    vm.runInContext('tab='+JSON.stringify(view)+';render()',app);
    assert.ok(elements.body.innerHTML.includes(view));
    assert.ok(!elements.body.innerHTML.includes("<script>"));
  }
});
