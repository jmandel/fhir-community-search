/**
 * Write the Confluence database out in the directory layout that Stoke's
 * Confluence port reads (jirafhir: scripts/port-confluence.ts --export <dir>):
 *
 *   pages/<id>.json        REST-shaped content: body.storage, version (+ author), history
 *                          (creator), ancestors, extensions.position, metadata.labels, space,
 *                          children.attachment (metadata and download link, no file),
 *                          restrictions.read (empty, on the page and each ancestor: the
 *                          database never stores a page that has, or inherits, a read
 *                          restriction, and the port refuses pages without this field)
 *   comments/<pageId>.json REST-shaped comments (body.storage, author, dates, parent comment)
 *   templates/<SPACE>.json space templates (experimental template API shape)
 *   users/<userKey>.json   { userKey, username, displayName }
 *   spaces.json            { KEY: { key, name, description, homepage: { id } } }
 *   binaries/index.json    [] — attachment binaries are not mirrored
 *   meta.json              { exportedAt, source, spaces }
 *
 * Not produced: views/ (rendered vote results; needs body.view per vote page).
 *
 *   bun run confluence/export-port.ts [--out <dir>] [--space FHIRI,FMG] [--db exports/community.db]
 *
 * --out defaults to exports/confluence/port/<spaces, lower case, joined by "-", or "all">.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { parseArgs } from "util";

const DEFAULT_DB_PATH = process.env.COMMUNITY_DB || new URL("../exports/community.db", import.meta.url).pathname;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    db: { type: "string", default: DEFAULT_DB_PATH },
    out: { type: "string" },
    space: { type: "string", multiple: true },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log("Usage: bun run confluence/export-port.ts [--out <dir>] [--space KEY,KEY] [--db path]\n  --out defaults to exports/confluence/port/<spaces or all>");
  process.exit(0);
}

const db = new Database(values.db as string, { readonly: true });
const version = (db.query("PRAGMA user_version").get() as any).user_version;
if (version < 2) throw new Error("Database is schema v1; run confluence:sync once to migrate and fill the port columns.");

const requested = ((values.space as string[] | undefined) || []).flatMap(v => v.split(",")).map(s => s.trim()).filter(Boolean);
const out = (values.out as string | undefined)
  || new URL(`../exports/confluence/port/${requested.length ? requested.join("-").toLowerCase() : "all"}`, import.meta.url).pathname;
for (const dir of ["pages", "comments", "templates", "users", "binaries"]) mkdirSync(join(out, dir), { recursive: true });
const write = (path: string, data: unknown) => writeFileSync(join(out, path), JSON.stringify(data));

const spaceRows = db.query("SELECT * FROM spaces WHERE page_count > 0 ORDER BY space_key").all() as any[];
const spaces = requested.length ? spaceRows.filter(s => requested.includes(s.space_key)) : spaceRows;
const spaceKeys = spaces.map(s => s.space_key as string);
if (!spaceKeys.length) throw new Error("No matching spaces with pages in the database.");

const users = new Map<string, any>((db.query("SELECT * FROM users").all() as any[]).map(u => [u.user_key, u]));
const userRef = (key: string | null, name: string | null) => {
  if (!key) return name ? { type: "known", displayName: name } : undefined;
  const u = users.get(key);
  return { type: "known", userKey: key, username: u?.username ?? undefined, displayName: u?.display_name ?? name ?? undefined };
};
const usedUsers = new Set<string>();
const use = (key: string | null) => { if (key) usedUsers.add(key); };

const inSpaces = `(${spaceKeys.map(() => "?").join(",")})`;
const attachmentsByPage = new Map<number, any[]>();
for (const a of db.query(`SELECT * FROM attachments WHERE space_key IN ${inSpaces}`).all(...spaceKeys) as any[]) {
  use(a.version_by_key); use(a.creator_key);
  const list = attachmentsByPage.get(a.page_id) ?? [];
  list.push({
    id: `att${a.id}`,
    type: "attachment",
    title: a.title,
    version: { number: a.version_number, when: a.version_when, by: userRef(a.version_by_key, a.version_by) },
    extensions: { mediaType: a.media_type, fileSize: a.file_size, comment: a.comment ?? undefined },
    _links: { download: a.download_path, webui: a.url?.replace("https://confluence.hl7.org", "") },
  });
  attachmentsByPage.set(a.page_id, list);
}

// The loader stores no page that has or inherits a read restriction (excluded_pages), so every
// exported page and ancestor is unrestricted; say so in the shape the port checks.
const unrestricted = () => ({ read: { restrictions: { user: { results: [] }, group: { results: [] } } } });

let pageCount = 0;
for (const p of db.query(`SELECT * FROM pages WHERE is_deleted = 0 AND space_key IN ${inSpaces}`).all(...spaceKeys) as any[]) {
  use(p.version_by_key); use(p.creator_key);
  const labels = JSON.parse(p.labels_full_json || "null") ?? (JSON.parse(p.labels_json || "[]") as string[]).map(name => ({ prefix: "global", name }));
  const atts = attachmentsByPage.get(p.id) ?? [];
  write(`pages/${p.id}.json`, {
    id: String(p.id),
    type: "page",
    status: p.status ?? "current",
    title: p.title,
    space: { key: p.space_key, name: p.space_name },
    version: { number: p.version_number, when: p.version_when, message: p.version_message ?? undefined, by: userRef(p.version_by_key, p.version_by) },
    history: { createdBy: userRef(p.creator_key, p.creator_name), createdDate: p.created_at },
    ancestors: (JSON.parse(p.ancestors_json || "[]") as any[]).map(a => ({ id: String(a.id), type: "page", title: a.title, restrictions: unrestricted() })),
    restrictions: unrestricted(),
    extensions: { position: p.position ?? "none" },
    metadata: { labels: { results: labels } },
    body: { storage: { value: p.body_storage ?? "", representation: "storage" } },
    children: { attachment: { results: atts, size: atts.length } },
    _links: { webui: p.url?.replace("https://confluence.hl7.org", "") },
  });
  pageCount++;
}

let commentCount = 0;
const commentsByPage = new Map<number, any[]>();
for (const c of db.query(`SELECT * FROM comments WHERE space_key IN ${inSpaces} ORDER BY created_at`).all(...spaceKeys) as any[]) {
  use(c.author_key); use(c.version_by_key);
  const list = commentsByPage.get(c.page_id) ?? [];
  list.push({
    id: String(c.id),
    type: "comment",
    status: c.status ?? "current",
    title: c.title,
    body: { storage: { value: c.body_storage ?? "", representation: "storage" } },
    version: { number: c.version_number, when: c.version_when, by: userRef(c.version_by_key, c.version_by) },
    history: { createdBy: userRef(c.author_key, c.author_name), createdDate: c.created_at },
    ancestors: c.parent_comment_id ? [{ id: String(c.parent_comment_id), type: "comment" }] : [],
    container: { id: String(c.page_id), type: "page" },
    extensions: { location: c.location, inlineProperties: c.inline_selection ? { originalSelection: c.inline_selection } : undefined, resolution: c.resolution ?? undefined },
    _links: { webui: c.url?.replace("https://confluence.hl7.org", "") },
  });
  commentsByPage.set(c.page_id, list);
  commentCount++;
}
for (const [pageId, list] of commentsByPage) write(`comments/${pageId}.json`, list);

let templateCount = 0;
for (const key of spaceKeys) {
  const rows = db.query("SELECT * FROM templates WHERE space_key = ? ORDER BY id").all(key) as any[];
  if (!rows.length) continue;
  write(`templates/${key}.json`, rows.map(t => ({
    templateId: String(t.id),
    name: t.name,
    description: t.description ?? "",
    templateType: t.template_type,
    labels: (JSON.parse(t.labels_json || "[]") as string[]).map(name => ({ prefix: "global", name })),
    originalTemplate: t.original_module_key ? { moduleKey: t.original_module_key } : undefined,
    body: { storage: { value: t.body_storage ?? "", representation: "storage" } },
  })));
  templateCount += rows.length;
}

for (const key of usedUsers) {
  const u = users.get(key);
  write(`users/${key}.json`, { userKey: key, username: u?.username ?? undefined, displayName: u?.display_name ?? undefined, type: u?.user_type ?? "known" });
}

write("spaces.json", Object.fromEntries(spaces.map(s => [s.space_key, {
  key: s.space_key,
  name: s.name,
  type: s.space_type,
  description: s.description ? { plain: { value: s.description } } : undefined,
  homepage: s.homepage_id ? { id: String(s.homepage_id) } : undefined,
}])));
write("binaries/index.json", []);
write("meta.json", {
  exportedAt: new Date().toISOString().slice(0, 10),
  source: "fhir-community-search confluence database (all spaces but the denylist; read-restricted pages excluded)",
  spaces: spaceKeys,
});
db.close();

console.log(`Wrote ${pageCount} pages, ${commentCount} comments, ${templateCount} templates, ${usedUsers.size} users in ${spaceKeys.length} space(s) to ${out}`);
