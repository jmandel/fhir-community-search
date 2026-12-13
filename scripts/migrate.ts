import { createIndexes, rebuildIssueFts } from "../jira/model";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, linkSync, unlinkSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { collectionPath, initialize } from "../lib/collection";

const target = resolve(collectionPath),
  temp = target + ".building.db";
const archive = resolve(".archive");
const phase = Bun.argv[2];
if (existsSync(target)) throw Error("Collection already exists");
if (phase === "base") {
  if (existsSync(temp)) throw Error("Unfinished migration already exists");
  initialize(temp);
} else if (phase !== "finish" || !existsSync(temp))
  throw Error("Run base then finish");
const db = new Database(temp, 2 | 64); // SQLITE_OPEN_READWRITE | SQLITE_OPEN_URI
db.exec("PRAGMA busy_timeout=15000; PRAGMA synchronous=NORMAL");
function copy(path: string, tables: string[], statePrefix?: string) {
  if (!existsSync(path)) throw Error("Missing migration input " + path);
  db.run("ATTACH ? AS src", [pathToFileURL(resolve(path)).href + "?mode=ro"]);
  db.transaction(() => {
    for (const table of tables) {
      const cols = (
        db.query("pragma main.table_info(" + table + ")").all() as any[]
      ).map((x) => x.name);
      db.exec(
        `INSERT INTO main.${table}(${cols}) SELECT ${cols} FROM src.${table}`
      );
      const row = db
        .query(
          `select (select count(*) from main.${table}) n,(select count(*) from src.${table}) old`
        )
        .get() as any;
      if (row.n !== row.old) throw Error("Row count mismatch " + table);
      console.log(table, row.n);
    }
    if (statePrefix !== undefined)
      db.run(
        "insert or replace into main.loader_state(key,value) select ?||key,value from src.loader_state",
        [statePrefix]
      );
  })();
  db.run("DETACH src");
}
if (phase === "base") {
  copy(
    "exports/confluence/data.db",
    [
      "spaces",
      "pages",
      "page_refs",
      "users",
      "templates",
      "comments",
      "attachments",
      "excluded_pages",
      "sync_runs",
    ],
    ""
  );
  copy("exports/confluence/raw.db", [
    "raw_items",
    "page_macros",
    "page_elements",
  ]);
  copy(
    "exports/jira/jira.db",
    ["issues", "raw", "restricted", "field_index", "filters", "projects"],
    "jira."
  );
  rebuildIssueFts(db);
  createIndexes(db);
  const z = Bun.argv[3] || "zulip/data.db";
  if (existsSync(z)) copy(z, ["streams", "messages"], "");
  for (const fts of ["pages_fts", "messages_fts"])
    db.exec(`insert into ${fts}(${fts},rank) values('integrity-check',1)`);
  if ((db.query("pragma quick_check").get() as any).quick_check !== "ok")
    throw Error("Invalid collection");
  db.run("insert into loader_state(key,value) values('migration.base','ok')");
  db.close();
} else {
  if (!db.query("select 1 from loader_state where key='migration.base'").get())
    throw Error("Incomplete base migration");
  const history = join(archive, "revisions.db");
  const before = new Database(history, { readonly: true });
  const expanded = before
    .query("select name from sqlite_master where name='expanded'")
    .get();
  before.close();
  copy(history, expanded ? ["revisions", "expanded"] : ["revisions"]);
  const deps = JSON.parse(
    readFileSync(join(archive, "dependencies.json"), "utf8")
  );
  const rows = readFileSync(join(archive, "files/results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((x) => JSON.parse(x));
  db.transaction(() => {
    for (const [id, r] of Object.entries<any>(deps))
      db.run("insert into filter_dependencies values(?,?,?,?)", [
        id,
        r.status,
        Number(!!r.shared),
        r.jql ?? null,
      ]);
    for (const r of rows) {
      const folder = ["sample", "wanted"].find((dir) =>
        existsSync(join(archive, "files", dir, r.key))
      );
      if (r.sha256) {
        if (!folder || !/^cf-att-[0-9]+-v[0-9]+$/.test(r.key))
          throw Error("Missing attachment");
        const bytes = readFileSync(join(archive, "files", folder, r.key));
        if (createHash("sha256").update(bytes).digest("hex") !== r.sha256)
          throw Error("Digest mismatch");
        const packed = Bun.zstdCompressSync(bytes);
        const compress = packed.length <= bytes.length * 0.95;
        db.run("insert or ignore into attachment_blobs values(?,?,?)", [
          r.sha256,
          compress ? packed : bytes,
          compress ? "zstd" : "identity",
        ]);
      }
      db.run(
        "insert into file_transfers(key,status,sha256,folder) values(?,?,?,?)",
        [r.key, r.status, r.sha256 ?? null, folder ?? null]
      );
    }
  })();
  console.log(
    "dependencies",
    Object.keys(deps).length,
    "transfers",
    rows.length
  );
  db.exec("pragma wal_checkpoint(truncate)");
  db.close();
  linkSync(temp, target);
  unlinkSync(temp);
}
