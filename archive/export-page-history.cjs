// Node 24+, playwright-core. Resumable private revision collection.
const { chromium } = require("playwright-core");
const { DatabaseSync } = require("node:sqlite");
const { readFileSync, statfsSync } = require("node:fs");
const { zstdCompressSync } = require("node:zlib");
const { setTimeout: pause } = require("node:timers/promises");
process.umask(0o077);
const [manifest, output] = process.argv.slice(2);
const pages = JSON.parse(readFileSync(manifest, "utf8"));
const db = new DatabaseSync(output);
db.exec("PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL");
const { chains, versions } = require("./history-batches.cjs");
// Only cache that CQL was attempted. An unexpanded chain still needs the
// version list and never counts as a missing revision on its own.
const tried = db.prepare("SELECT 1 FROM expanded WHERE page=? AND version=?");
const remember = db.prepare("INSERT OR REPLACE INTO expanded VALUES(?,?)");
const known = db.prepare(
  "SELECT version FROM revisions WHERE page=? AND version>=1 AND version<?"
);
const put = db.prepare("INSERT INTO revisions VALUES(?,?,?,?)");
const origin = "https://confluence.hl7.org";
async function run() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  let n = 0,
    missing = 0,
    last = 0,
    calls = 0,
    skipped = 0;
  const pending = new Map();
  for (const page of pages) {
    const { id, version_number: max, space_key } = page;
    if (
      !Number.isSafeInteger(id) ||
      !Number.isSafeInteger(max) ||
      max < 1 ||
      !space_key ||
      space_key.toUpperCase() === "HL7BM"
    )
      throw Error("Invalid manifest");
    if (max === 1) continue;
    const seen = new Set(known.all(id, max).map((row) => row.version));
    if (seen.size < max - 1) pending.set(page, seen);
  }
  function record(page, v, r) {
    const seen = pending.get(page);
    if (!seen || seen.has(v)) return;
    const { id, space_key: space } = page;
    const status = !r ? 204 : r.space.key === space ? 200 : 409;
    const data =
      status === 200
        ? zstdCompressSync(
            Buffer.from(
              JSON.stringify({
                id,
                title: r.title,
                space,
                version: r.version,
                body: r.body.storage,
              })
            )
          )
        : null;
    put.run(id, v, status, data);
    n++;
    if (status !== 200) missing++;
    seen.add(v);
    if (seen.size === page.version_number - 1) pending.delete(page);
  }
  async function get(path) {
    if (calls % 25 === 0) {
      const fs = statfsSync(output);
      if (fs.bavail * fs.bsize < 3e9) throw Error("Low disk");
      console.log("Run progress", {
        calls,
        n,
        missing,
        pagesLeft: pending.size,
        skipped,
      });
    }
    const url = origin + path;
    calls++;
    let result;
    for (let attempt = 0; attempt < 5; attempt++) {
      await pause(Math.max(0, 1000 + last - Date.now()));
      last = Date.now();
      if (calls % 900 === 1 && attempt === 0) {
        const response = await tab.goto(url, { waitUntil: "domcontentloaded" });
        if (new URL(tab.url()).origin !== origin)
          throw Error("Sign-in required");
        result = { status: response.status(), text: await response.text() };
      } else {
        result = await tab.evaluate(async (url) => {
          const r = await fetch(url, {
            signal: AbortSignal.timeout(30000),
            redirect: "error",
          });
          return {
            status: r.status,
            text: await r.text(),
            delay: Number(r.headers.get("retry-after")),
          };
        }, url);
      }
      if (result.status !== 429 && result.status < 500) break;
      await pause(Math.max(30 * 2 ** attempt, result.delay || 0) * 1000);
    }
    if (result.status === 400 && path.startsWith("/rest/api/content/search?"))
      return { batchRejected: true };
    if (result.status === 404 && result.text.trim().startsWith("{"))
      return null;
    if (result.status !== 200)
      throw Error("Unexpected HTTP status " + result.status);
    return JSON.parse(result.text);
  }
  try {
    // Alternate empty expansion batches with individual lists. This makes
    // progress on the backlog even when expansion stops at a retention gap.
    const split = Number(process.argv[4]) || pages.length;
    for (const group of [pages.slice(0, split), pages.slice(split)]) {
      const short = group
        .filter((p) => pending.has(p))
        .filter(
          (p) => p.version_number <= 11 && !tried.get(p.id, p.version_number)
        )
        .sort((a, b) => a.version_number - b.version_number);
      let depthLimit = 10;
      const waiting = group.filter(
        (p) => pending.has(p) && tried.get(p.id, p.version_number)
      );
      let cursor = 0;
      while (short.length) {
        const size = Math.min(
          20,
          Math.floor(50 / (short[0].version_number - 1))
        );
        const batch = short.splice(0, size);
        if (batch[0].version_number - 1 > depthLimit) break;
        const previous = n;
        if (!(await chains(batch, get, record)))
          depthLimit = batch[0].version_number - 2;
        for (const p of batch) remember.run(p.id, p.version_number);
        if (n === previous && cursor < waiting.length) {
          const p = waiting[cursor++];
          if (pending.has(p)) await versions(p, get, record);
        }
      }
      for (const page of group) {
        if (!pending.has(page)) continue;
        if (!(await versions(page, get, record))) skipped++;
      }
    }
    if (pending.size)
      throw Error("Unexpected missing version lists: " + pending.size);
    console.log("Completed", n, "missing", missing, "requests", calls);
  } finally {
    await tab.close();
    await browser.close();
  }
}
run().catch((e) => {
  console.error(
    "Paused",
    e.name,
    /^(Unexpected|Invalid manifest|Low disk|Sign-in required)/.test(e.message)
      ? e.message
      : e.message.match(
          /Execution context was destroyed|Failed to fetch|closed|Timeout|SQLite|locked|Protocol error|Invalid URL/i
        )?.[0] ?? "Check session or network"
  );
  process.exit(1);
});
