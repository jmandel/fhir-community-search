// Read only the private manifests from the requesting importer. No cookie export,
// redirects or original filenames in output. Nothing here authorizes publishing.
const fs = require("node:fs");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { encode, decode } = require("./blobs.cjs");
const [snapshot, inventory] = process.argv.slice(2);
const origin = "https://confluence.hl7.org";

function pathFor(item, row) {
  if (
    !row ||
    !/^[1-9]\d*$/.test(item.page) ||
    !/^[1-9]\d*$/.test(item.id) ||
    item.key !== "cf-att-" + item.id + "-v" + item.version ||
    row.version_number !== item.version ||
    !(item.version > 0) ||
    row.file_size !== item.size ||
    item.size < 1 ||
    !Number.isSafeInteger(item.size) ||
    row.media_type !== item.type ||
    String(row.page_id) !== item.page
  )
    return;
  if (typeof row.download_path !== "string") return;
  const url = new URL(row.download_path, origin);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/download/attachments/" + item.page + "/") ||
    url.searchParams.getAll("version").length !== 1 ||
    url.searchParams.get("version") !== String(item.version)
  )
    return;
  return url.pathname + url.search;
}

function batches(sample, wanted) {
  return [
    ["sample", sample.filter((item) => item.priority)],
    ["wanted", wanted],
    ["sample", sample.filter((item) => !item.priority)],
  ];
}

// Keep the Blob in Chromium. A full video encoded as a single base64
// message can exceed the DevTools transport limit.
async function readBlob(response, size) {
  const data = Buffer.allocUnsafe(size);
  for (let start = 0; start < size; start += 2 ** 20) {
    const end = Math.min(size, start + 2 ** 20);
    const encoded = await response.evaluate(
      ({ blob }, [start, end]) =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(",")[1]);
          reader.onerror = reject;
          reader.readAsDataURL(blob.slice(start, end));
        }),
      [start, end]
    );
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length !== end - start) throw Error("Transfer mismatch");
    bytes.copy(data, start);
  }
  return data;
}

function recordTransfer(db, key, status, folder, bytes) {
  const blob = bytes ? encode(bytes) : null;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (blob)
      db.prepare(
        "insert or ignore into attachment_blobs(sha256,data,codec) values(?,?,?)"
      ).run(...blob);
    db.prepare(
      "insert into file_transfers(key,status,sha256,folder) values(?,?,?,?)"
    ).run(key, status, blob?.[0] ?? null, folder);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
async function run() {
  process.umask(0o077);
  const { chromium } = require("playwright-core");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(snapshot);
  db.exec("pragma busy_timeout=15000");
  const lookup = db.prepare(
    "SELECT page_id,version_number,media_type,file_size,download_path FROM attachments WHERE id=?"
  );

  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  try {
    await tab.goto(origin + "/rest/api/content/40743450", {
      waitUntil: "domcontentloaded",
    });
    if (new URL(tab.url()).origin !== origin) throw Error("Unexpected origin");
    let next = 0,
      errors = 0;
    const confirmed = new Map();
    const mismatched = new Set();
    const verify = db.prepare("select * from attachment_blobs where sha256=?");
    for (const entry of db
      .prepare("select * from file_transfers order by id")
      .iterate()) {
      if (entry.sha256) {
        confirmed.set(entry.key, entry.sha256);
        mismatched.delete(entry.key);
      } else if (["mismatch", "oversize"].includes(entry.status))
        mismatched.add(entry.key);
    }
    const read = (manifest) =>
      JSON.parse(fs.readFileSync(join(inventory, manifest + ".json"), "utf8"));
    const { maxFileBytes } = read("attachment-policy");
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0)
      throw Error("Invalid file limit");
    for (const [manifest, items] of batches(read("sample"), read("wanted"))) {
      let completed = 0,
        missed = 0;
      for (const item of items) {
        if (item.size > maxFileBytes)
          throw Error("File exceeds request policy");
        const path = pathFor(item, lookup.get(item.id));
        if (!path) {
          missed++;
          continue;
        }
        // A versioned file with different bytes remains a link. Never
        // redownload every known mismatch at the start of each run.
        if (mismatched.has(item.key)) {
          missed++;
          continue;
        }
        const digest = confirmed.get(item.key);
        const existing = digest && verify.get(digest);
        if (existing && decode(existing).length === item.size) {
          completed++;
          errors = 0;
          continue;
        }
        const disk = fs.statfsSync(snapshot);
        if (disk.bavail * disk.bsize < 3e9 + item.size) throw Error("Low disk");
        await wait(Math.max(0, next - Date.now()));
        next = Date.now() + 1500;
        const response = await tab.evaluateHandle(
          async ({ path, size, type }) => {
            const r = await fetch(path, {
              credentials: "same-origin",
              cache: "no-store",
              redirect: "manual",
              signal: AbortSignal.timeout(
                Math.max(30000, Math.ceil(size / 250000) * 1000)
              ),
            });
            if (r.status !== 200) return { status: r.status };
            if (Number(r.headers.get("content-length")) > size)
              return { status: "oversize" };
            const blob = await r.blob();
            if (
              blob.size !== size ||
              (blob.type.startsWith("text/html") && type !== "text/html")
            )
              return { status: "mismatch" };
            return { status: 200, blob };
          },
          { path, size: item.size, type: item.type }
        );
        const result = { status: await response.evaluate((r) => r.status) };
        let data;
        try {
          if (result.status === 200) {
            data = await readBlob(response, item.size);
            completed++;
            errors = 0;
          } else {
            missed++;
            errors++;
          }
        } finally {
          await response.dispose();
        }
        recordTransfer(db, item.key, result.status, manifest, data);
        if (
          [401, 403, 405, 429].includes(result.status) ||
          result.status >= 500 ||
          errors >= 10
        )
          throw Error("Paused after HTTP " + result.status);
        if ((completed + missed) % 100 === 0)
          console.log(manifest, { completed, missed });
      }
      console.log(manifest, { completed, missed, total: items.length });
    }
  } finally {
    await tab.close();
    await browser.close();
    db.close();
  }
}
module.exports = { pathFor, batches, readBlob, recordTransfer };
if (require.main === module)
  run().catch((e) => {
    console.error(
      /^(Paused after HTTP|Unexpected origin|Low disk)/.test(e.message)
        ? e.message
        : e.name
    );
    process.exitCode = 1;
  });
