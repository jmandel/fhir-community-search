/**
 * HL7 Confluence search CLI.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { parseArgs } from "util";

const DB_PATH = process.env.FHIR_CONFLUENCE_DB || new URL("./data.db", import.meta.url).pathname;
const DEFAULT_KINDS = ["minutes", "agenda", "publication-request"];

function getDb(dbPath: string): Database {
  if (!existsSync(dbPath)) {
    throw new Error(`Confluence database not found: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function truncate(text: string | null | undefined, limit: number): string {
  const value = (text || "").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function parseJsonList(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function kindCondition(kind: string | undefined, params: Record<string, any>): string {
  if (kind === "any") return "";
  if (kind) {
    params.$kind = kind;
    return " AND p.page_kind = $kind";
  }

  DEFAULT_KINDS.forEach((value, index) => {
    params[`$kind${index}`] = value;
  });
  return ` AND p.page_kind IN (${DEFAULT_KINDS.map((_, index) => `$kind${index}`).join(", ")})`;
}

function normalizeFtsQuery(query: string): string {
  const trimmed = query.trim();
  if (/^[A-Za-z][A-Za-z0-9]+-\d+$/.test(trimmed)) {
    return `"${trimmed.replace(/"/g, '""')}"`;
  }
  return query;
}

function fts(db: Database, query: string, options: { limit: number; json: boolean; kind?: string; includeDeleted: boolean }) {
  const params: Record<string, any> = { $query: normalizeFtsQuery(query), $limit: options.limit };
  let sql = `
    SELECT p.id, p.space_key, p.title, p.page_kind, p.version_when, p.url,
           snippet(pages_fts, 5, '[', ']', '...', 32) AS snippet
    FROM pages_fts fts
    JOIN pages p ON p.rowid = fts.rowid
    WHERE pages_fts MATCH $query
  `;

  if (!options.includeDeleted) sql += " AND p.is_deleted = 0";
  sql += kindCondition(options.kind, params);
  sql += " ORDER BY rank LIMIT $limit";

  const rows = db.query(sql).all(params) as any[];
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  console.log(`Confluence FTS: "${query}"${options.kind ? ` kind=${options.kind}` : " high-signal kinds"}`);
  if (rows.length === 0) {
    console.log("No results found.");
    return;
  }

  for (const row of rows) {
    console.log(`\n${row.id} [${row.space_key}/${row.page_kind}] ${row.title}`);
    if (row.version_when) console.log(`  Updated: ${row.version_when}`);
    if (row.url) console.log(`  ${row.url}`);
    console.log(`  ${truncate(row.snippet, 300)}`);
  }
  console.log(`\n--- ${rows.length} page(s) ---`);
}

function refs(db: Database, type: string, value: string, options: { limit: number; json: boolean; includeDeleted: boolean }) {
  const rows = db.query(`
    SELECT p.id, p.space_key, p.title, p.page_kind, p.version_when, p.url, r.ref_type, r.ref_value, r.context
    FROM page_refs r
    JOIN pages p ON p.id = r.page_id
    WHERE r.ref_type = $type AND r.ref_value = $value
      ${options.includeDeleted ? "" : "AND p.is_deleted = 0"}
    ORDER BY p.version_when DESC
    LIMIT $limit
  `).all({ $type: type, $value: type === "jira" ? value.toUpperCase() : value, $limit: options.limit }) as any[];

  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  console.log(`Confluence references: ${type} ${value}`);
  if (rows.length === 0) {
    console.log("No references found.");
    return;
  }

  for (const row of rows) {
    console.log(`\n${row.id} [${row.space_key}/${row.page_kind}] ${row.title}`);
    if (row.url) console.log(`  ${row.url}`);
    if (row.context) console.log(`  ${truncate(row.context, 300)}`);
  }
  console.log(`\n--- ${rows.length} page(s) ---`);
}

function renderSnapshot(row: any, refRows: any[], comments: any[] = [], attachments: any[] = []): string {
  const labels = parseJsonList(row.labels_json);
  const lines: string[] = [];
  lines.push(`# ${row.title}`);
  lines.push("");
  lines.push(`**URL:** ${row.url || ""}`);
  lines.push(`**Space:** ${row.space_key}${row.space_name ? ` - ${row.space_name}` : ""}`);
  lines.push(`**Kind:** ${row.page_kind}`);
  lines.push(`**Version:** ${row.version_number || "unknown"}${row.version_when ? ` (${row.version_when})` : ""}`);
  if (row.version_by) lines.push(`**Last editor:** ${row.version_by}`);
  if (row.parent_title) lines.push(`**Parent:** ${row.parent_title}`);
  if (row.ancestors_text) lines.push(`**Ancestors:** ${row.ancestors_text}`);
  if (labels.length) lines.push(`**Labels:** ${labels.join(", ")}`);
  lines.push("");

  if (refRows.length) {
    lines.push("## References");
    lines.push("");
    for (const ref of refRows) {
      const url = ref.url ? ` (${ref.url})` : "";
      lines.push(`- ${ref.ref_type}: ${ref.ref_value}${url}`);
    }
    lines.push("");
  }

  lines.push("## Text");
  lines.push("");
  lines.push(row.plain_text || "");

  if (attachments.length) {
    lines.push("");
    lines.push("## Attachments");
    lines.push("");
    for (const a of attachments) {
      const size = a.file_size ? ` ${Math.round(a.file_size / 1024)} kB` : "";
      lines.push(`- ${a.title} (${a.media_type || "unknown"}${size}) https://confluence.hl7.org${(a.download_path || "").replace(/\?.*$/, "")}`);
    }
  }

  if (comments.length) {
    lines.push("");
    lines.push("## Comments");
    lines.push("");
    for (const c of comments) {
      const reply = c.parent_comment_id ? ` (reply to ${c.parent_comment_id})` : "";
      lines.push(`- ${c.id} ${c.author_name || "unknown"}, ${c.created_at || ""}${c.location === "inline" ? " [inline]" : ""}${reply}: ${truncate(c.plain_text, 500)}`);
    }
  }
  return lines.join("\n");
}

function snapshot(db: Database, id: string, json: boolean) {
  const row = db.query("SELECT * FROM pages WHERE id = ?").get(Number(id)) as any;
  if (!row) {
    console.error(`Page ${id} not found.`);
    return;
  }

  const refRows = db.query(`
    SELECT ref_type, ref_value, url, context
    FROM page_refs
    WHERE page_id = ?
    ORDER BY ref_type, ref_value
  `).all(Number(id)) as any[];

  const hasTable = (name: string) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const comments = hasTable("comments")
    ? db.query("SELECT id, parent_comment_id, location, author_name, created_at, plain_text FROM comments WHERE page_id = ? ORDER BY created_at").all(Number(id)) as any[]
    : [];
  const attachments = hasTable("attachments")
    ? db.query("SELECT id, title, media_type, file_size, download_path FROM attachments WHERE page_id = ? ORDER BY title").all(Number(id)) as any[]
    : [];

  if (json) {
    console.log(JSON.stringify({ ...row, refs: refRows, comments, attachments }, null, 2));
  } else {
    console.log(renderSnapshot(row, refRows, comments, attachments));
  }
}

function stats(db: Database, json: boolean) {
  const totals = db.query(`
    SELECT COUNT(*) AS total_pages,
           SUM(CASE WHEN is_deleted = 0 THEN 1 ELSE 0 END) AS active_pages,
           SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS deleted_pages
    FROM pages
  `).get() as any;
  const fts = db.query("SELECT COUNT(*) AS cnt FROM pages_fts").get() as any;
  const kinds = db.query(`
    SELECT page_kind, COUNT(*) AS cnt
    FROM pages
    WHERE is_deleted = 0
    GROUP BY page_kind
    ORDER BY cnt DESC
  `).all() as any[];

  const spaces = db.query(`
    SELECT space_key, COUNT(*) AS cnt, MAX(version_when) AS latest
    FROM pages
    WHERE is_deleted = 0
    GROUP BY space_key
    ORDER BY cnt DESC
  `).all() as any[];
  const count = (table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
    ? (db.query(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as any).cnt
    : null;
  const extra = {
    comments: count("comments"),
    attachments: count("attachments"),
    templates: count("templates"),
    users: count("users"),
    excluded_restricted_pages: count("excluded_pages"),
  };

  if (json) {
    console.log(JSON.stringify({ ...totals, fts_rows: fts.cnt, ...extra, by_kind: kinds, by_space: spaces }, null, 2));
    return;
  }

  console.log("Confluence Database Statistics");
  console.log("=".repeat(60));
  console.log(`Active pages: ${totals.active_pages}`);
  console.log(`Total page records: ${totals.total_pages}`);
  console.log(`Deleted page records: ${totals.deleted_pages}`);
  console.log(`FTS rows: ${fts.cnt}`);
  for (const [name, value] of Object.entries(extra)) {
    if (value !== null) console.log(`${name.replace(/_/g, " ").replace(/^./, c => c.toUpperCase())}: ${value}`);
  }

  console.log("\nBy kind:");
  for (const row of kinds) console.log(`  ${row.page_kind.padEnd(20)} ${String(row.cnt).padStart(8)}`);

  console.log(`\nBy space (${spaces.length}):`);
  for (const row of spaces) {
    console.log(`  ${row.space_key.padEnd(10)} ${String(row.cnt).padStart(8)}  latest ${row.latest || "unknown"}`);
  }
}

function execSql(db: Database, query: string, json: boolean) {
  const rows = db.query(query).all();
  if (json) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log(rows);
  }
}

function printHelp() {
  console.log(`
HL7 Confluence Search

Usage:
  bun run confluence:search -- <command> [args] [options]

Commands:
  fts <query>             Full-text search
  snapshot <page-id>      Render one full page snapshot
  refs <type> <value>     Pages mentioning a reference, e.g. refs jira FHIR-56048
  stats                   Database statistics
  sql <query>             Raw SQL query

Options:
  --db <path>             SQLite database path. Default: confluence/data.db (or $FHIR_CONFLUENCE_DB)
  --limit <n>             Max rows. Default: 20
  --kind <kind|any>       Page kind filter. Default: minutes, agenda, publication-request
  --include-deleted       Include soft-deleted pages
  --json                  JSON output
  --help                  Show this help
`);
}

async function main() {
  const args = Bun.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  const { values, positionals } = parseArgs({
    args,
    options: {
      db: { type: "string", default: DB_PATH },
      limit: { type: "string", default: "20" },
      kind: { type: "string" },
      "include-deleted": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const command = positionals[0];
  const db = getDb(values.db as string);
  const limit = Number.parseInt(values.limit as string, 10);
  const json = values.json as boolean;
  const includeDeleted = values["include-deleted"] as boolean;

  try {
    switch (command) {
      case "fts":
        if (!positionals[1]) throw new Error("fts requires a query");
        fts(db, positionals.slice(1).join(" "), { limit, json, kind: values.kind as string | undefined, includeDeleted });
        break;
      case "refs":
        if (!positionals[1] || !positionals[2]) throw new Error("refs requires <type> <value>");
        refs(db, positionals[1], positionals[2], { limit, json, includeDeleted });
        break;
      case "snapshot":
        if (!positionals[1]) throw new Error("snapshot requires a page id");
        snapshot(db, positionals[1], json);
        break;
      case "stats":
        stats(db, json);
        break;
      case "sql":
        if (!positionals[1]) throw new Error("sql requires a query");
        execSql(db, positionals.slice(1).join(" "), json);
        break;
      default:
        printHelp();
        process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
