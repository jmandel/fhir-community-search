// Read numeric dependencies from Confluence macro parameters. No JQL or identities in logs.
// Keep signed-in definitions private and separate from globally shared filters.
const fs = require("node:fs");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

function references(query) {
  return [...query.matchAll(/\bfilter\s*=\s*["']?([1-9]\d{0,12})\b/gi)].map(
    (m) => m[1]
  );
}
function referencesIn(data, ids) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(data, {
    readOnly: true,
  });
  const queue = new Set();
  try {
    for (const r of db
      .prepare(
        "SELECT page_id,params_json FROM page_macros WHERE macro_name='jira'"
      )
      .iterate()) {
      if (!ids.has(r.page_id)) continue;
      const q = JSON.parse(r.params_json).jqlQuery;
      if (typeof q === "string") for (const id of references(q)) queue.add(id);
    }
    return queue;
  } finally {
    db.close();
  }
}
async function run() {
  process.umask(0o077);
  const { chromium } = require("playwright-core");
  const [data, out] = process.argv.slice(2);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(data);
  db.exec("pragma busy_timeout=15000");
  const initial = Object.fromEntries(
    db
      .prepare("select id,jql from filters where jql is not null")
      .all()
      .map((r) => [r.id, r.jql])
  );
  const queue = referencesIn(
    data,
    new Set(read(join(out, "inventory.json")).map((r) => r.id))
  );
  const records = Object.fromEntries(
    db
      .prepare("select * from filter_dependencies")
      .all()
      .map((r) => [r.id, r])
  );
  const save = db.prepare(
    "insert or replace into filter_dependencies(id,status,shared,jql) values(?,?,?,?)"
  );
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  try {
    for (const id of queue) {
      if (initial[id]) {
        for (const nested of references(initial[id])) queue.add(nested);
        continue;
      }
      if (!records[id]) {
        await wait(550);
        const url = "https://jira.hl7.org/rest/api/2/filter/" + id;
        const response = await tab.goto(url, { waitUntil: "domcontentloaded" });
        if (
          !response ||
          response.url() !== url ||
          !response.headers()["content-type"]?.startsWith("application/json")
        )
          throw Error("Check Jira session");
        const status = response.status();
        const data = await response.json();
        if (
          status === 200 &&
          String(data.id) === id &&
          typeof data.jql === "string"
        ) {
          const shared =
            data.sharePermissions?.some((p) => p.type === "global") === true;
          records[id] = { status, shared, jql: data.jql };
        } else if ([400, 403, 404].includes(status)) records[id] = { status };
        else throw Error("Paused at HTTP " + status);
        save.run(
          id,
          records[id].status,
          Number(!!records[id].shared),
          records[id].jql ?? null
        );
      }
      for (const nested of references(records[id].jql || "")) queue.add(nested);
    }
  } finally {
    db.close();
    await tab.close();
    await browser.close();
    console.log("Filter dependencies", queue.size);
  }
}
module.exports = { references, referencesIn };
if (require.main === module)
  run().catch((e) => {
    console.error(e.name);
    process.exitCode = 1;
  });
