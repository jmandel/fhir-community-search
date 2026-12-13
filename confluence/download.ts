/**
 * HL7 Confluence downloader.
 *
 * Mirrors Confluence pages into SQLite with external-content FTS, extracted
 * references, and the raw material a page port needs: storage XHTML, the page
 * tree, labels, versions and authors, comments, attachment metadata, space
 * home pages and space templates.
 *
 * Publication rule: every global space is crawled except a denylist
 * (`--exclude-space`, default EXCLUDED_SPACES: the HL7 Board space and empty
 * test/config spaces), and a page is never stored when it, or any ancestor,
 * has a read restriction. Excluded pages are recorded by id in
 * `excluded_pages`; their content is not stored.
 */

import { Database } from "bun:sqlite";
import { dirname } from "path";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { parseArgs } from "util";
import { openTransport, RequestPool, WafError, HttpError } from "../lib/http";
import {
  BASE_URL, type ApiPage, type ApiUser,
  labelsFor, ancestorsFor, normalizeBody, classifyPage, hashContent, extractRefs,
} from "./text";
import { RawStore } from "./raw";

const DEFAULT_DB_PATH = process.env.COMMUNITY_DB || new URL("../exports/community.db", import.meta.url).pathname;
const DEFAULT_COOKIE_FILE = "confluence-cookie.txt";
const SCHEMA_VERSION = 2;
const WG_SPACES = [
  "FHIRI", "FMG", "FHIR", "FCP", "FCPCC", "TSC", "SGB", "ARB", "MnM", "VOC",
  "VMAH", "CONF", "TA", "TSMG", "PUB", "EST", "ITS", "INM", "SEC",
  "PA", "PC", "OO", "SD", "CDS", "CDA", "EHR", "CGW", "HCD", "BRR", "ARD",
  "CIC", "IMIN", "CIMI", "PHAR", "PHWG", "HSS", "MH", "LHS",
];
/** `all` is resolved at run time: every global space not on the exclude list. */
const SPACE_PRESETS: Record<string, string[] | "discover"> = {
  fhiri: ["FHIRI"],
  wg: WG_SPACES,
  all: "discover",
};
// The local crawl excludes internal, test and configuration spaces.
const EXCLUDED_SPACES: Record<string,string> = Object.fromEntries(
 "HL7BM TKS TPSGB BDT DRAWIOCONFIG SPAR HL7P HSID PMO IC ATSD CP".split(" ").map(key=>[key,"excluded by collection policy"])
);
const DEFAULT_PRESET = "wg";
const MANIFEST_LIMIT = 200;
const BODY_SEARCH_LIMIT = 50;
const COMMENT_SEARCH_LIMIT = 50;
const ATTACHMENT_SEARCH_LIMIT = 200;
const DEFAULT_OVERLAP_DAYS = 2;
// 1 request per second at most. On 2026-12-12 about 3 requests/s for 100 s (alongside another
// client) drew the WAF challenge even from a browser tab; 0.5/s for 6 min did not.
const DEFAULT_REQUEST_DELAY_MS = 1000;
const DEFAULT_CONCURRENCY = 2;
const USER_AGENT = "fhir-community-search-confluence/0.2";

const RESTRICTION_EXPAND = "restrictions.read.restrictions.user,restrictions.read.restrictions.group";
const MANIFEST_EXPAND = `version,space,ancestors,${RESTRICTION_EXPAND}`;
const BODY_EXPAND = "body.storage,version,ancestors,space,metadata.labels,history";
const COMMENT_EXPAND = "body.storage,version,history,container,ancestors,extensions.location,extensions.inlineProperties,extensions.resolution";
const ATTACHMENT_EXPAND = "version,history,container,metadata.mediaType,metadata.comment,extensions";

interface SyncOptions {
  anonymous: boolean;
  excludeSpaces: Map<string, string>;
  concurrency: number;
  dbPath: string;
  fetchExportView: boolean;
  full: boolean;
  limitPages?: number;
  overlapDays: number;
  preset: string;
  reprocessSkipped: boolean;
  since?: string;
  skipComments: boolean;
  skipAttachments: boolean;
  skipTemplates: boolean;
  syncStartedAt: Date;
  spaces: string[];
}

interface Counts {
  seen: number;
  fetched: number;
  skipped: number;
  excluded: number;
  comments: number;
  attachments: number;
  templates: number;
  errors: number;
}

interface ManifestEntry {
  page: ApiPage;
  ownRestriction: boolean;
  users: number;
  groups: string[];
}

interface SpaceInfo {
  key: string;
  name: string;
  type?: string;
  status?: string;
  homepageId?: string;
  description?: string;
}

let pool: RequestPool;
/** Local raw archive (null with --no-raw). */
let raw: RawStore | null = null;

// ---------- cookies ----------

function parseCookies(cookieStr: string): string {
  let input = cookieStr.trim();

  const curlCookieMatch =
    input.match(/(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/) ||
    input.match(/(?:^|\s)(?:-b|--cookie)\s+([^\s\\]+)/);
  const curlHeaderMatch = input.match(/(?:^|\s)-H\s+(['"])\s*Cookie:\s*([\s\S]*?)\1/i);

  if (curlCookieMatch) {
    input = curlCookieMatch[2] || curlCookieMatch[1];
  } else if (curlHeaderMatch) {
    input = curlHeaderMatch[2];
  } else {
    const headerMatch = input.match(/(?:^|\r?\n)\s*Cookie:\s*([^\r\n]+)/i);
    if (headerMatch) input = headerMatch[1];
  }

  return input.replace(/\\\r?\n/g, " ").trim();
}

function loadCookies(cookieFile?: string): string | undefined {
  const path = cookieFile || DEFAULT_COOKIE_FILE;
  if (!existsSync(path)) return undefined;
  const cookies = parseCookies(readFileSync(path, "utf-8"));
  return cookies || undefined;
}

// ---------- HTTP ----------

function apiUrl(path: string, params: Record<string, string> = {}): URL {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

function apiGet(path: string, params: Record<string, string> = {}): Promise<any> {
  return pool.getJson(apiUrl(path, params));
}

async function validateAuth(options: SyncOptions): Promise<void> {
  if (options.anonymous) {
    console.log("Running in explicit anonymous mode.");
    return;
  }
  const user = await apiGet("/rest/api/user/current");
  const displayName = user.displayName || user.name || user.username || "";
  if (!displayName || user.type === "anonymous" || displayName.toLowerCase() === "anonymous") {
    throw new Error("Confluence session did not authenticate; refusing to scrape as anonymous (pass --anonymous to allow).");
  }
  console.log(`Authenticated to Confluence as ${displayName}`);
}

/** Every page of a CQL search, `limit` results per request. */
async function* cqlSearch(cql: string, expand: string, limit: number, maxResults?: number): AsyncGenerator<ApiPage[]> {
  let start = 0;
  let total = 0;
  while (true) {
    const page = await apiGet("/rest/api/content/search", { cql, limit: String(limit), start: String(start), expand });
    const results = (page.results || []) as ApiPage[];
    if (results.length === 0) return;
    yield results;
    total += results.length;
    if (maxResults !== undefined && total >= maxResults) return;
    if (!page._links?.next) return;
    start += results.length;
  }
}

// ---------- schema ----------

const PAGE_COLUMNS_V2: Array<[string, string]> = [
  ["position", "INTEGER"],
  ["created_at", "TEXT"],
  ["creator_key", "TEXT"],
  ["creator_name", "TEXT"],
  ["version_by_key", "TEXT"],
  ["version_message", "TEXT"],
  ["labels_full_json", "TEXT"],
];

export function ensureDatabase(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 60000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
      id INTEGER PRIMARY KEY,
      space_key TEXT NOT NULL,
      space_name TEXT,
      title TEXT NOT NULL,
      page_kind TEXT NOT NULL,
      status TEXT,
      version_number INTEGER,
      version_when TEXT,
      version_by TEXT,
      url TEXT,
      parent_id INTEGER,
      parent_title TEXT,
      ancestors_json TEXT,
      ancestors_text TEXT,
      labels_json TEXT,
      labels_text TEXT,
      body_storage TEXT,
      body_export_view TEXT,
      plain_text TEXT,
      raw_json TEXT,
      content_hash TEXT,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      fetched_at TEXT
    );

    CREATE TABLE IF NOT EXISTS page_refs (
      page_id INTEGER NOT NULL,
      ref_type TEXT NOT NULL,
      ref_value TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      context TEXT,
      PRIMARY KEY (page_id, ref_type, ref_value, url),
      FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS spaces (
      space_key TEXT PRIMARY KEY,
      name TEXT,
      default_included INTEGER NOT NULL DEFAULT 0,
      watermark_date TEXT,
      last_manifest_sync_at TEXT,
      last_successful_sync_at TEXT,
      last_full_scan_at TEXT,
      page_count INTEGER
    );

    CREATE TABLE IF NOT EXISTS loader_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      mode TEXT NOT NULL,
      spaces TEXT NOT NULL,
      pages_seen INTEGER NOT NULL DEFAULT 0,
      pages_fetched INTEGER NOT NULL DEFAULT 0,
      pages_skipped INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0
    );
  `);

  migrateToV2(db);

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
      space_key,
      title,
      page_kind,
      labels_text,
      ancestors_text,
      plain_text,
      content='pages',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
      INSERT INTO pages_fts(rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES (new.id, new.space_key, new.title, new.page_kind, new.labels_text, new.ancestors_text, new.plain_text);
    END;

    CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
      INSERT INTO pages_fts(pages_fts, rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES('delete', old.id, old.space_key, old.title, old.page_kind, old.labels_text, old.ancestors_text, old.plain_text);
    END;

    CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE ON pages BEGIN
      INSERT INTO pages_fts(pages_fts, rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES('delete', old.id, old.space_key, old.title, old.page_kind, old.labels_text, old.ancestors_text, old.plain_text);
      INSERT INTO pages_fts(rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES (new.id, new.space_key, new.title, new.page_kind, new.labels_text, new.ancestors_text, new.plain_text);
    END;

    CREATE INDEX IF NOT EXISTS idx_pages_space_kind ON pages(space_key, page_kind);
    CREATE INDEX IF NOT EXISTS idx_pages_version_when ON pages(version_when);
    CREATE INDEX IF NOT EXISTS idx_pages_parent ON pages(parent_id);
    CREATE INDEX IF NOT EXISTS idx_page_refs_value ON page_refs(ref_type, ref_value);
    CREATE INDEX IF NOT EXISTS idx_comments_page ON comments(page_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_page ON attachments(page_id);
  `);

  const pageCount = db.query("SELECT COUNT(*) AS cnt FROM pages").get() as any;
  const ftsCount = db.query("SELECT COUNT(*) AS cnt FROM pages_fts").get() as any;
  if (pageCount.cnt !== ftsCount.cnt) {
    console.log(`Rebuilding Confluence FTS (${ftsCount.cnt} indexed rows for ${pageCount.cnt} pages)...`);
    db.exec("INSERT INTO pages_fts(pages_fts) VALUES('rebuild')");
  }

  return db;
}

/**
 * Schema v2: port material (comments, attachments, templates, users), page
 * creator/position columns, space home page and exclusion, and the excluded-pages ledger.
 * Additive, so v1 databases upgrade in place; v1 rows keep working and gain
 * the new columns on their next fetch (or with --full).
 */
function migrateToV2(db: Database) {
  const current = (db.query("PRAGMA user_version").get() as any).user_version as number;
  if (current >= SCHEMA_VERSION) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    const pageCols = new Set((db.query("PRAGMA table_info(pages)").all() as any[]).map(c => c.name));
    for (const [name, type] of PAGE_COLUMNS_V2) {
      if (!pageCols.has(name)) db.exec(`ALTER TABLE pages ADD COLUMN ${name} ${type}`);
    }
    const spaceCols = new Set((db.query("PRAGMA table_info(spaces)").all() as any[]).map(c => c.name));
    for (const [name, type] of [
      ["space_type", "TEXT"],
      ["space_status", "TEXT"],
      ["description", "TEXT"],
      ["homepage_id", "INTEGER"],
      ["excluded_reason", "TEXT"],
      ["checked_at", "TEXT"],
    ]) {
      if (!spaceCols.has(name)) db.exec(`ALTER TABLE spaces ADD COLUMN ${name} ${type}`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        user_key TEXT PRIMARY KEY,
        username TEXT,
        display_name TEXT,
        user_type TEXT,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY,
        page_id INTEGER NOT NULL,
        space_key TEXT NOT NULL,
        parent_comment_id INTEGER,
        location TEXT,
        inline_selection TEXT,
        resolution TEXT,
        status TEXT,
        title TEXT,
        body_storage TEXT,
        plain_text TEXT,
        author_key TEXT,
        author_name TEXT,
        created_at TEXT,
        version_number INTEGER,
        version_when TEXT,
        version_by_key TEXT,
        version_by TEXT,
        url TEXT,
        last_seen_at TEXT,
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id INTEGER PRIMARY KEY,
        page_id INTEGER NOT NULL,
        space_key TEXT NOT NULL,
        title TEXT NOT NULL,
        media_type TEXT,
        file_size INTEGER,
        comment TEXT,
        version_number INTEGER,
        version_when TEXT,
        version_by_key TEXT,
        version_by TEXT,
        creator_key TEXT,
        created_at TEXT,
        download_path TEXT,
        url TEXT,
        last_seen_at TEXT,
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY,
        space_key TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        template_type TEXT,
        labels_json TEXT,
        original_module_key TEXT,
        body_storage TEXT,
        last_seen_at TEXT
      );

      -- Pages seen in a crawled space but deliberately not stored because they,
      -- or an ancestor, carry a read restriction. Ids only: no title or body.
      CREATE TABLE IF NOT EXISTS excluded_pages (
        id INTEGER PRIMARY KEY,
        space_key TEXT NOT NULL,
        reason TEXT NOT NULL,           -- 'read-restricted' | 'ancestor-read-restricted'
        restricted_ancestor_id INTEGER, -- for ancestor-read-restricted
        restriction_users INTEGER,      -- number of users on the page's own read restriction
        restriction_groups TEXT,        -- JSON array of group names on its own read restriction
        first_excluded_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_excluded_space ON excluded_pages(space_key);
    `);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.prepare(`
      INSERT INTO loader_state (key, value) VALUES ('schema_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).run(String(SCHEMA_VERSION));
    db.exec("COMMIT");
    if (current > 0 || (db.query("SELECT COUNT(*) AS cnt FROM pages").get() as any).cnt > 0) {
      console.log(`Migrated Confluence database schema ${current || 1} -> ${SCHEMA_VERSION}.`);
    }
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// ---------- rows ----------

function nowIso(): string {
  return new Date().toISOString();
}

function upsertUser(db: Database, user: ApiUser | undefined, seenAt: string) {
  if (!user?.userKey) return;
  db.prepare(`
    INSERT INTO users (user_key, username, display_name, user_type, last_seen_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_key) DO UPDATE SET
      username = COALESCE(excluded.username, users.username),
      display_name = COALESCE(excluded.display_name, users.display_name),
      user_type = COALESCE(excluded.user_type, users.user_type),
      last_seen_at = excluded.last_seen_at
  `).run(user.userKey, user.username || null, user.displayName || null, user.type || null, seenAt);
}

function userName(user: ApiUser | undefined): string | null {
  return user?.displayName || user?.username || null;
}

function positionOf(page: ApiPage): number | null {
  const pos = page.extensions?.position;
  if (pos === null || pos === undefined || pos === "none" || pos === "") return null;
  const n = Number(pos);
  return Number.isFinite(n) ? n : null;
}

function pageUrl(page: ApiPage): string {
  return page._links?.webui ? `${BASE_URL}${page._links.webui}` : `${BASE_URL}/pages/viewpage.action?pageId=${page.id}`;
}

function insertRefs(db: Database, id: number, page: ApiPage, plainText: string) {
  db.prepare("DELETE FROM page_refs WHERE page_id = ?").run(id);
  const insertRef = db.prepare(`
    INSERT OR IGNORE INTO page_refs (page_id, ref_type, ref_value, url, context)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const ref of extractRefs(page, plainText)) {
    insertRef.run(id, ref.type, ref.value, ref.url, ref.context);
  }
}

function upsertPage(db: Database, page: ApiPage, seenAt: string, options: SyncOptions) {
  const id = Number(page.id);
  const labels = labelsFor(page);
  const ancestors = ancestorsFor(page).map(a => ({ id: a.id, title: a.title }));
  const parent = ancestors[ancestors.length - 1];
  const storage = page.body?.storage?.value || "";
  const exportView = page.body?.export_view?.value || null;
  const plainText = normalizeBody(storage || exportView || "");
  const pageKind = classifyPage(page.title, labels, ancestors);
  const labelsFull = (page.metadata?.labels?.results || []).map(l => ({ prefix: l.prefix || "global", name: l.name || l.label }));

  upsertUser(db, page.version?.by, seenAt);
  upsertUser(db, page.history?.createdBy, seenAt);

  db.prepare(`
    INSERT INTO pages (
      id, space_key, space_name, title, page_kind, status, version_number, version_when, version_by,
      url, parent_id, parent_title, ancestors_json, ancestors_text, labels_json, labels_text,
      body_storage, body_export_view, plain_text, raw_json, content_hash, is_deleted, last_seen_at, fetched_at,
      position, created_at, creator_key, creator_name, version_by_key, version_message, labels_full_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      space_key = excluded.space_key,
      space_name = excluded.space_name,
      title = excluded.title,
      page_kind = excluded.page_kind,
      status = excluded.status,
      version_number = excluded.version_number,
      version_when = excluded.version_when,
      version_by = excluded.version_by,
      url = excluded.url,
      parent_id = excluded.parent_id,
      parent_title = excluded.parent_title,
      ancestors_json = excluded.ancestors_json,
      ancestors_text = excluded.ancestors_text,
      labels_json = excluded.labels_json,
      labels_text = excluded.labels_text,
      body_storage = excluded.body_storage,
      body_export_view = excluded.body_export_view,
      plain_text = excluded.plain_text,
      raw_json = excluded.raw_json,
      content_hash = excluded.content_hash,
      is_deleted = 0,
      last_seen_at = excluded.last_seen_at,
      fetched_at = excluded.fetched_at,
      position = excluded.position,
      created_at = excluded.created_at,
      creator_key = excluded.creator_key,
      creator_name = excluded.creator_name,
      version_by_key = excluded.version_by_key,
      version_message = excluded.version_message,
      labels_full_json = excluded.labels_full_json
  `).run(
    id,
    page.space?.key || "",
    page.space?.name || "",
    page.title,
    pageKind,
    page.status || null,
    page.version?.number || null,
    page.version?.when || null,
    userName(page.version?.by),
    pageUrl(page),
    parent?.id ? Number(parent.id) : null,
    parent?.title || null,
    JSON.stringify(ancestors),
    ancestors.map(a => a.title).join(" > "),
    JSON.stringify(labels),
    labels.join(" "),
    storage || null,
    exportView,
    plainText,
    null,
    hashContent(page.title, storage, exportView || ""),
    seenAt,
    positionOf(page),
    page.history?.createdDate || null,
    page.history?.createdBy?.userKey || null,
    userName(page.history?.createdBy),
    page.version?.by?.userKey || null,
    page.version?.message || null,
    JSON.stringify(labelsFull),
  );

  insertRefs(db, id, page, plainText);
  raw?.put("page", id, page, { space: page.space?.key, pageId: id, version: page.version?.number ?? null });
  raw?.indexPage(id, storage);
}

function reprocessStoredPage(db: Database, id: number, seenAt: string) {
  const row = db.query("SELECT * FROM pages WHERE id = ?").get(id) as any;
  if (!row?.body_storage && !row?.body_export_view) return;
  const labels = (JSON.parse(row.labels_json || "[]") as string[]).map(String);
  const ancestors = JSON.parse(row.ancestors_json || "[]") as Array<{ id: string; title: string }>;
  const storage = row.body_storage || "";
  const exportView = row.body_export_view || "";
  const plainText = normalizeBody(storage || exportView);
  db.prepare(`
    UPDATE pages SET page_kind = ?, ancestors_text = ?, labels_text = ?, plain_text = ?, content_hash = ?, last_seen_at = ?
    WHERE id = ?
  `).run(
    classifyPage(row.title, labels, ancestors),
    ancestors.map(a => a.title).join(" > "),
    labels.join(" "),
    plainText,
    hashContent(row.title, storage, exportView),
    seenAt,
    id,
  );
  const page: ApiPage = {
    id: String(id),
    title: row.title,
    body: { storage: { value: storage }, export_view: exportView ? { value: exportView } : undefined },
    _links: row.url?.startsWith(BASE_URL) ? { webui: row.url.slice(BASE_URL.length) } : undefined,
  };
  insertRefs(db, id, page, plainText);
}

/** Version unchanged: refresh manifest-level fields without refetching the body. */
function touchManifestPage(db: Database, page: ApiPage, seenAt: string, reprocess: boolean) {
  const ancestors = ancestorsFor(page).map(a => ({ id: a.id, title: a.title }));
  const parent = ancestors[ancestors.length - 1];
  db.prepare(`
    UPDATE pages
    SET space_key = ?, space_name = ?, title = ?, status = ?, version_number = ?, version_when = ?,
        version_by = ?, url = ?, parent_id = ?, parent_title = ?, ancestors_json = ?, ancestors_text = ?,
        position = COALESCE(?, position), is_deleted = 0, last_seen_at = ?
    WHERE id = ?
  `).run(
    page.space?.key || "",
    page.space?.name || "",
    page.title,
    page.status || null,
    page.version?.number || null,
    page.version?.when || null,
    userName(page.version?.by),
    pageUrl(page),
    parent?.id ? Number(parent.id) : null,
    parent?.title || null,
    JSON.stringify(ancestors),
    ancestors.map(a => a.title).join(" > "),
    positionOf(page),
    seenAt,
    Number(page.id),
  );
  if (reprocess) reprocessStoredPage(db, Number(page.id), seenAt);
}

/** Remove every stored trace of a page that must not be in the database. */
function purgePage(db: Database, id: number) {
  raw?.purgePage(id);
  db.prepare("DELETE FROM comments WHERE page_id = ?").run(id);
  db.prepare("DELETE FROM attachments WHERE page_id = ?").run(id);
  db.prepare("DELETE FROM page_refs WHERE page_id = ?").run(id);
  db.prepare("DELETE FROM pages WHERE id = ?").run(id);
}

function recordExcluded(db: Database, space: string, entry: { id: number; reason: string; ancestor?: number; users?: number; groups?: string[] }, seenAt: string) {
  db.prepare(`
    INSERT INTO excluded_pages (id, space_key, reason, restricted_ancestor_id, restriction_users, restriction_groups, first_excluded_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      space_key = excluded.space_key,
      reason = excluded.reason,
      restricted_ancestor_id = excluded.restricted_ancestor_id,
      restriction_users = excluded.restriction_users,
      restriction_groups = excluded.restriction_groups,
      last_seen_at = excluded.last_seen_at
  `).run(
    entry.id, space, entry.reason, entry.ancestor ?? null, entry.users ?? null,
    entry.groups ? JSON.stringify(entry.groups) : null, seenAt, seenAt,
  );
  purgePage(db, entry.id);
}

function upsertComment(db: Database, comment: ApiPage, pageId: number, space: string, seenAt: string) {
  const parent = (comment.ancestors || []).filter(a => a.type === "comment").pop();
  const storage = comment.body?.storage?.value || "";
  upsertUser(db, comment.version?.by, seenAt);
  upsertUser(db, comment.history?.createdBy, seenAt);
  raw?.put("comment", comment.id, comment, { space, pageId, version: comment.version?.number ?? null });
  const inline = comment.extensions?.inlineProperties;
  const resolution = comment.extensions?.resolution;
  db.prepare(`
    INSERT INTO comments (
      id, page_id, space_key, parent_comment_id, location, inline_selection, resolution, status, title,
      body_storage, plain_text, author_key, author_name, created_at, version_number, version_when,
      version_by_key, version_by, url, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      page_id = excluded.page_id, space_key = excluded.space_key, parent_comment_id = excluded.parent_comment_id,
      location = excluded.location, inline_selection = excluded.inline_selection, resolution = excluded.resolution,
      status = excluded.status, title = excluded.title, body_storage = excluded.body_storage,
      plain_text = excluded.plain_text, author_key = excluded.author_key, author_name = excluded.author_name,
      created_at = excluded.created_at, version_number = excluded.version_number, version_when = excluded.version_when,
      version_by_key = excluded.version_by_key, version_by = excluded.version_by, url = excluded.url,
      last_seen_at = excluded.last_seen_at
  `).run(
    Number(comment.id),
    pageId,
    space,
    parent ? Number(parent.id) : null,
    comment.extensions?.location || null,
    inline?.originalSelection || null,
    resolution ? (typeof resolution === "string" ? resolution : resolution.status || JSON.stringify(resolution)) : null,
    comment.status || null,
    comment.title || null,
    storage || null,
    normalizeBody(storage),
    comment.history?.createdBy?.userKey || comment.version?.by?.userKey || null,
    userName(comment.history?.createdBy) || userName(comment.version?.by),
    comment.history?.createdDate || null,
    comment.version?.number || null,
    comment.version?.when || null,
    comment.version?.by?.userKey || null,
    userName(comment.version?.by),
    comment._links?.webui ? `${BASE_URL}${comment._links.webui}` : null,
    seenAt,
  );
}

function upsertAttachment(db: Database, att: ApiPage, pageId: number, space: string, seenAt: string) {
  raw?.put("attachment", att.id, att, { space, pageId, version: att.version?.number ?? null });
  upsertUser(db, att.version?.by, seenAt);
  upsertUser(db, att.history?.createdBy, seenAt);
  db.prepare(`
    INSERT INTO attachments (
      id, page_id, space_key, title, media_type, file_size, comment, version_number, version_when,
      version_by_key, version_by, creator_key, created_at, download_path, url, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      page_id = excluded.page_id, space_key = excluded.space_key, title = excluded.title,
      media_type = excluded.media_type, file_size = excluded.file_size, comment = excluded.comment,
      version_number = excluded.version_number, version_when = excluded.version_when,
      version_by_key = excluded.version_by_key, version_by = excluded.version_by,
      creator_key = excluded.creator_key, created_at = excluded.created_at,
      download_path = excluded.download_path, url = excluded.url, last_seen_at = excluded.last_seen_at
  `).run(
    Number(String(att.id).replace(/^att/, "")),
    pageId,
    space,
    att.title,
    att.extensions?.mediaType || att.metadata?.mediaType || null,
    att.extensions?.fileSize ?? null,
    att.extensions?.comment || att.metadata?.comment || null,
    att.version?.number || null,
    att.version?.when || null,
    att.version?.by?.userKey || null,
    userName(att.version?.by),
    att.history?.createdBy?.userKey || null,
    att.history?.createdDate || null,
    att._links?.download || null,
    att._links?.webui ? `${BASE_URL}${att._links.webui}` : null,
    seenAt,
  );
}

// ---------- dates and windows ----------

function parseConfluenceDate(value: string): Date {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const date = new Date(trimmed);
    if (!Number.isNaN(date.getTime())) return date;
  }
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!match) throw new Error(`Invalid Confluence CQL date/time: ${value}`);
  const [, year, month, day, hour = "00", minute = "00"] = match;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)));
}

function formatCqlDateTime(value: string | Date): string {
  const date = typeof value === "string" ? parseConfluenceDate(value) : value;
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid Confluence CQL date/time: ${value}`);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function subtractDays(dateText: string, days: number): string {
  const date = parseConfluenceDate(dateText);
  date.setUTCDate(date.getUTCDate() - days);
  return formatCqlDateTime(date);
}

function getWatermarkStart(db: Database, space: string, overlapDays: number): string | null {
  const spaceRow = db.query("SELECT watermark_date FROM spaces WHERE space_key = ?").get(space) as any;
  if (spaceRow?.watermark_date) return subtractDays(spaceRow.watermark_date, overlapDays);
  const pageRow = db.query("SELECT MAX(version_when) AS max_when FROM pages WHERE space_key = ?").get(space) as any;
  if (pageRow?.max_when) return subtractDays(pageRow.max_when, overlapDays);
  return null;
}

function cqlFor(space: string, type: string, since?: string, until?: string): string {
  const clauses = [`space="${space}"`, `type=${type}`];
  if (since) clauses.push(`lastmodified >= "${since}"`);
  if (until) clauses.push(`lastmodified < "${until}"`);
  return clauses.join(" AND ");
}

function describeCqlWindow(since?: string, until?: string): string {
  if (since && until) return `(since ${since}, until ${until})`;
  if (since) return `(since ${since})`;
  if (until) return `(before ${until})`;
  return "(all pages)";
}

// ---------- spaces ----------

/** All global spaces. */
async function discoverSpaces(): Promise<SpaceInfo[]> {
  const spaces: SpaceInfo[] = [];
  let start = 0;
  while (true) {
    const page = await apiGet("/rest/api/space", { type: "global", limit: "500", start: String(start) });
    for (const s of page.results || []) {
      spaces.push({ key: s.key, name: s.name, type: s.type, status: s.status });
    }
    if (!page._links?.next || !(page.results || []).length) break;
    start += page.results.length;
  }
  return spaces;
}

async function spaceDetails(space: string): Promise<{ name?: string; type?: string; status?: string; homepageId?: string; description?: string }> {
  const s = await apiGet(`/rest/api/space/${encodeURIComponent(space)}`, { expand: "homepage,description.plain,metadata.labels" });
  raw?.put("space", space, s, { space });
  return {
    name: s.name,
    type: s.type,
    status: s.status,
    homepageId: s.homepage?.id,
    description: s.description?.plain?.value || undefined,
  };
}

function saveSpaceInfo(db: Database, info: SpaceInfo, excludedReason: string | null, checkedAt: string) {
  db.prepare(`
    INSERT INTO spaces (space_key, name, default_included, space_type, space_status, description, homepage_id, excluded_reason, checked_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(space_key) DO UPDATE SET
      name = COALESCE(excluded.name, spaces.name),
      space_type = COALESCE(excluded.space_type, spaces.space_type),
      space_status = COALESCE(excluded.space_status, spaces.space_status),
      description = COALESCE(excluded.description, spaces.description),
      homepage_id = COALESCE(excluded.homepage_id, spaces.homepage_id),
      excluded_reason = excluded.excluded_reason,
      checked_at = excluded.checked_at
  `).run(
    info.key, info.name || null, info.type || null, info.status || null, info.description || null,
    info.homepageId ? Number(info.homepageId) : null,
    excludedReason,
    checkedAt,
  );
}

function finishSpace(db: Database, space: string, watermark: string | undefined, full: boolean) {
  db.prepare(`
    UPDATE spaces SET
      watermark_date = COALESCE(?, watermark_date),
      last_manifest_sync_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      last_successful_sync_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      last_full_scan_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE last_full_scan_at END,
      page_count = (SELECT COUNT(*) FROM pages WHERE space_key = ? AND is_deleted = 0)
    WHERE space_key = ?
  `).run(watermark || null, full ? 1 : 0, space, space);
}

// ---------- restrictions ----------

function restrictionOf(page: ApiPage): { restricted: boolean; users: number; groups: string[] } {
  const r = page.restrictions?.read?.restrictions;
  const users = (r?.user?.results || []).length;
  const groups = (r?.group?.results || []).map(g => g.name || "").filter(Boolean);
  return { restricted: users > 0 || groups.length > 0, users, groups };
}

const ancestorRestrictionCache = new Map<string, boolean>();

/**
 * Own read restriction of a page outside the manifest. Ancestors missing from
 * a space's manifest are usually archived pages, which need status=archived.
 * An ancestor that still cannot be read counts as restricted (fail closed).
 */
async function fetchOwnRestriction(id: string): Promise<boolean> {
  for (const extra of [{}, { status: "archived" }] as Array<Record<string, string>>) {
    try {
      const page = await apiGet(`/rest/api/content/${encodeURIComponent(id)}`, { expand: RESTRICTION_EXPAND, ...extra });
      return restrictionOf(page).restricted;
    } catch (error) {
      // 403/404, or a 500 that outlasted the retries (seen for some archived ancestors).
      if (!(error instanceof HttpError)) throw error;
    }
  }
  console.warn(`\n  ancestor ${id} is not readable; treating its descendants as restricted`);
  return true;
}

/**
 * Whether an ancestor (not in this manifest batch) has its own read
 * restriction. Uses the local ledger first: a stored page is known
 * unrestricted as of its last check, an excluded page with reason
 * read-restricted is known restricted. Otherwise asks the API.
 */
async function ancestorHasOwnRestriction(db: Database, id: string): Promise<boolean> {
  if (ancestorRestrictionCache.has(id)) return ancestorRestrictionCache.get(id)!;
  const excluded = db.query("SELECT reason FROM excluded_pages WHERE id = ?").get(Number(id)) as any;
  if (excluded?.reason === "read-restricted") return true;
  let restricted: boolean;
  const stored = db.query("SELECT 1 FROM pages WHERE id = ?").get(Number(id));
  if (stored && !excluded) {
    restricted = false;
  } else {
    restricted = await fetchOwnRestriction(id);
  }
  ancestorRestrictionCache.set(id, restricted);
  return restricted;
}

// ---------- per-space sync ----------

async function syncSpace(db: Database, space: string, options: SyncOptions, remaining: { pages: number | null }, counts: Counts) {
  const seenAt = nowIso();
  const since = options.since
    ? formatCqlDateTime(options.since)
    : (!options.full ? getWatermarkStart(db, space, options.overlapDays) || undefined : undefined);
  const until = since ? formatCqlDateTime(options.syncStartedAt) : undefined;
  const fullSpace = !since && remaining.pages === null;
  const pageCql = cqlFor(space, "page", since, until);

  console.log(`\n${space}: manifest ${describeCqlWindow(since, until)}`);

  // 1. Manifest with ancestors and read restrictions.
  const manifest = new Map<string, ManifestEntry>();
  const limitBefore = remaining.pages;
  let maxVersionWhen: string | undefined;
  for await (const batch of cqlSearch(pageCql, MANIFEST_EXPAND, MANIFEST_LIMIT, remaining.pages ?? undefined)) {
    for (const page of batch) {
      if (remaining.pages !== null && manifest.size >= remaining.pages) break;
      const r = restrictionOf(page);
      manifest.set(page.id, { page, ownRestriction: r.restricted, users: r.users, groups: r.groups });
      if (page.version?.when && (!maxVersionWhen || page.version.when > maxVersionWhen)) maxVersionWhen = page.version.when;
    }
  }
  if (remaining.pages !== null) remaining.pages = Math.max(0, remaining.pages - manifest.size);
  counts.seen += manifest.size;

  // 2. Restriction inheritance: a page is excluded if it or any ancestor has a read restriction.
  await prefetchAncestors(db, manifest);
  const allowed: ManifestEntry[] = [];
  let excludedHere = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entry of manifest.values()) {
      const id = Number(entry.page.id);
      if (entry.ownRestriction) {
        recordExcluded(db, space, { id, reason: "read-restricted", users: entry.users, groups: entry.groups }, seenAt);
        excludedHere++;
        continue;
      }
      let restrictedAncestor: string | undefined;
      for (const ancestor of entry.page.ancestors || []) {
        const inBatch = manifest.get(ancestor.id);
        const restricted = inBatch ? inBatch.ownRestriction : ancestorHasOwnRestrictionSync(db, ancestor.id);
        if (restricted) { restrictedAncestor = ancestor.id; break; }
      }
      if (restrictedAncestor) {
        recordExcluded(db, space, { id, reason: "ancestor-read-restricted", ancestor: Number(restrictedAncestor) }, seenAt);
        excludedHere++;
        continue;
      }
      db.prepare("DELETE FROM excluded_pages WHERE id = ?").run(id);
      allowed.push(entry);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
  counts.excluded += excludedHere;

  // 3. Bodies for new or changed pages.
  const needed = new Set<string>();
  db.exec("BEGIN IMMEDIATE");
  for (const entry of allowed) {
    const row = db.query("SELECT version_number, body_storage IS NOT NULL OR body_export_view IS NOT NULL AS has_body, creator_key FROM pages WHERE id = ?").get(Number(entry.page.id)) as any;
    // v1 rows (no creator_key) are refetched once to fill the v2 columns.
    if (row && row.has_body && row.version_number === (entry.page.version?.number ?? null) && row.creator_key && (!raw || raw.has("page", entry.page.id))) {
      touchManifestPage(db, entry.page, seenAt, options.reprocessSkipped);
      counts.skipped++;
    } else {
      needed.add(entry.page.id);
    }
  }
  db.exec("COMMIT");

  if (needed.size > 0) {
    const bodySearchCost = Math.ceil(manifest.size / BODY_SEARCH_LIMIT);
    const useBodySearch = !options.fetchExportView && bodySearchCost < needed.size;
    if (useBodySearch) {
      for await (const batch of cqlSearch(pageCql, BODY_EXPAND, BODY_SEARCH_LIMIT)) {
        db.exec("BEGIN IMMEDIATE");
        for (const page of batch) {
          if (!needed.has(page.id)) continue;
          upsertPage(db, page, seenAt, options);
          needed.delete(page.id);
          counts.fetched++;
        }
        db.exec("COMMIT");
        process.stdout.write(`\r  ${space}: fetched ${counts.fetched} (run total), ${needed.size} left in space`);
        if (needed.size === 0) break;
      }
    }
    // Per-page fetch for the remainder (small change sets, export view, or pages that moved mid-crawl).
    const expand = `${BODY_EXPAND}${options.fetchExportView ? ",body.export_view" : ""}`;
    await Promise.all([...needed].map(async id => {
      try {
        const page = await apiGet(`/rest/api/content/${encodeURIComponent(id)}`, { expand });
        db.exec("BEGIN IMMEDIATE");
        upsertPage(db, page, seenAt, options);
        db.exec("COMMIT");
        counts.fetched++;
      } catch (error: any) {
        if (db.inTransaction) db.exec("ROLLBACK");
        if (error instanceof WafError || /HTTP 40[13]/.test(error.message)) throw error;
        counts.errors++;
        console.warn(`\n  ${id}: ${error.message}`);
      }
    }));
  }

  // 4. Comments and attachments (same CQL window), kept only for stored pages.
  const storedPage = db.prepare("SELECT 1 FROM pages WHERE id = ? AND is_deleted = 0");
  if (!options.skipComments) {
    const seen = new Set<number>();
    for await (const batch of cqlSearch(cqlFor(space, "comment", since, until), COMMENT_EXPAND, COMMENT_SEARCH_LIMIT)) {
      db.exec("BEGIN IMMEDIATE");
      for (const comment of batch) {
        const pageId = Number(comment.container?.id);
        if (comment.container?.type !== "page" || !storedPage.get(pageId)) continue;
        upsertComment(db, comment, pageId, space, seenAt);
        seen.add(Number(comment.id));
        counts.comments++;
      }
      db.exec("COMMIT");
    }
    if (fullSpace) {
      db.prepare("DELETE FROM comments WHERE space_key = ? AND last_seen_at <> ?").run(space, seenAt);
      raw?.pruneSpace(space, "comment", new Set([...seen].map(String)));
    }
  }
  if (!options.skipAttachments) {
    const seenAttachments = new Set<string>();
    for await (const batch of cqlSearch(cqlFor(space, "attachment", since, until), ATTACHMENT_EXPAND, ATTACHMENT_SEARCH_LIMIT)) {
      db.exec("BEGIN IMMEDIATE");
      for (const att of batch) {
        const pageId = Number(att.container?.id);
        if (att.container?.type !== "page" || !storedPage.get(pageId)) continue;
        upsertAttachment(db, att, pageId, space, seenAt);
        seenAttachments.add(String(att.id));
        counts.attachments++;
      }
      db.exec("COMMIT");
    }
    if (fullSpace) {
      db.prepare("DELETE FROM attachments WHERE space_key = ? AND last_seen_at <> ?").run(space, seenAt);
      raw?.pruneSpace(space, "attachment", seenAttachments);
    }
  }

  // 5. Templates (small; refreshed every run).
  if (!options.skipTemplates) {
    try {
      counts.templates += await syncTemplates(db, space, seenAt);
    } catch (error: any) {
      if (error instanceof WafError) throw error;
      console.warn(`\n  ${space}: templates not fetched: ${error.message}`);
    }
  }

  // 6. Deletions need a complete manifest.
  if (fullSpace) {
    const result = db.prepare("UPDATE pages SET is_deleted = 1 WHERE space_key = ? AND last_seen_at <> ? AND is_deleted = 0").run(space, seenAt) as any;
    if (result.changes) console.log(`\n  marked ${result.changes} missing page(s) deleted`);
  }

  // A --limit-pages run that cut the manifest short must not advance the watermark.
  const truncated = limitBefore !== null && manifest.size >= limitBefore;
  finishSpace(db, space, maxVersionWhen && !truncated ? formatCqlDateTime(maxVersionWhen) : undefined, options.full && fullSpace);
  const stored = (db.query("SELECT COUNT(*) AS cnt FROM pages WHERE space_key = ? AND is_deleted = 0").get(space) as any).cnt;
  console.log(`\r  ${space}: manifest ${manifest.size}, excluded ${excludedHere} (restricted), stored ${stored}; run: fetched ${counts.fetched}, skipped ${counts.skipped}, comments ${counts.comments}, attachments ${counts.attachments}, ${pool.requests} requests`);
}

// The exclusion pass runs inside a transaction, so API lookups for unknown
// ancestors are resolved before it (see prefetchAncestors) and read here.
function ancestorHasOwnRestrictionSync(db: Database, id: string): boolean {
  if (ancestorRestrictionCache.has(id)) return ancestorRestrictionCache.get(id)!;
  const excluded = db.query("SELECT reason FROM excluded_pages WHERE id = ?").get(Number(id)) as any;
  if (excluded) return excluded.reason === "read-restricted";
  // Unknown ancestors were prefetched; a stored page is unrestricted.
  return false;
}

async function syncTemplates(db: Database, space: string, seenAt: string): Promise<number> {
  let start = 0;
  let n = 0;
  while (true) {
    // Confluence DC serves space templates only from the experimental API.
    const page = await apiGet("/rest/experimental/template/page", { spaceKey: space, expand: "body.storage", limit: "100", start: String(start) });
    const results = page.results || [];
    db.exec("BEGIN IMMEDIATE");
    for (const t of results) {
      raw?.put("template", t.templateId, t, { space });
      db.prepare(`
        INSERT INTO templates (id, space_key, name, description, template_type, labels_json, original_module_key, body_storage, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          space_key = excluded.space_key, name = excluded.name, description = excluded.description,
          template_type = excluded.template_type, labels_json = excluded.labels_json,
          original_module_key = excluded.original_module_key, body_storage = excluded.body_storage,
          last_seen_at = excluded.last_seen_at
      `).run(
        Number(t.templateId),
        space,
        t.name,
        t.description || null,
        t.templateType || null,
        JSON.stringify((t.labels || []).map((l: any) => l.name || l.label)),
        t.originalTemplate?.moduleKey || null,
        t.body?.storage?.value || null,
        seenAt,
      );
      n++;
    }
    db.exec("COMMIT");
    if (!page._links?.next || results.length === 0) break;
    start += results.length;
  }
  const stale = db.query("SELECT id FROM templates WHERE space_key = ? AND last_seen_at <> ?").all(space, seenAt) as any[];
  db.prepare("DELETE FROM templates WHERE space_key = ? AND last_seen_at <> ?").run(space, seenAt);
  if (raw && stale.length) {
    const live = (db.query("SELECT id FROM templates WHERE space_key = ?").all(space) as any[]).map(r => String(r.id));
    raw.pruneSpace(space, "template", new Set(live));
  }
  return n;
}

/** Look up restriction state for ancestors that are neither in the batch nor known locally. */
async function prefetchAncestors(db: Database, manifest: Map<string, ManifestEntry>) {
  const unknown = new Set<string>();
  for (const entry of manifest.values()) {
    if (entry.ownRestriction) continue;
    for (const ancestor of entry.page.ancestors || []) {
      if (manifest.has(ancestor.id) || ancestorRestrictionCache.has(ancestor.id)) continue;
      const known = db.query("SELECT 1 FROM excluded_pages WHERE id = ? UNION ALL SELECT 1 FROM pages WHERE id = ?").get(Number(ancestor.id), Number(ancestor.id));
      if (!known) unknown.add(ancestor.id);
    }
  }
  await Promise.all([...unknown].map(id => ancestorHasOwnRestriction(db, id)));
  return unknown.size;
}

// ---------- orchestration ----------

async function resolveSpaces(db: Database, options: SyncOptions): Promise<string[]> {
  const checkedAt = nowIso();
  const discover = options.preset === "all" && options.spaces.length === 0;
  const requested = discover ? (await discoverSpaces()).map(s => s.key) : options.spaces;
  if (discover) console.log(`Discovered ${requested.length} global spaces.`);

  const keep = requested.filter(key => !options.excludeSpaces.has(key));
  const excluded = requested.filter(key => options.excludeSpaces.has(key));
  db.exec("BEGIN IMMEDIATE");
  for (const key of excluded) {
    saveSpaceInfo(db, { key, name: key }, options.excludeSpaces.get(key)!, checkedAt);
  }
  db.exec("COMMIT");
  await Promise.all(keep.map(async key => {
    const details = await spaceDetails(key);
    saveSpaceInfo(db, { key, ...details, name: details.name || key }, null, checkedAt);
  }));
  console.log(`Crawling ${keep.length} space(s); excluded: ${excluded.length ? excluded.map(k => `${k} (${options.excludeSpaces.get(k)})`).join(", ") : "none"}`);

  // Anything stored from an excluded space goes; with the `all` preset, so does
  // anything from a space that no longer exists.
  const storedSpaces = (db.query("SELECT DISTINCT space_key FROM pages").all() as any[]).map(r => r.space_key as string);
  const purge = storedSpaces.filter(key => options.excludeSpaces.has(key) || (discover && !keep.includes(key)));
  if (purge.length) {
    console.log(`Purging stored pages from ${purge.join(", ")}.`);
    db.exec("BEGIN IMMEDIATE");
    for (const key of purge) {
      db.prepare("DELETE FROM comments WHERE space_key = ?").run(key);
      db.prepare("DELETE FROM attachments WHERE space_key = ?").run(key);
      db.prepare("DELETE FROM templates WHERE space_key = ?").run(key);
      db.prepare("DELETE FROM page_refs WHERE page_id IN (SELECT id FROM pages WHERE space_key = ?)").run(key);
      db.prepare("DELETE FROM pages WHERE space_key = ?").run(key);
    }
    db.exec("COMMIT");
  }
  for (const key of [...excluded, ...purge]) raw?.purgeSpace(key);
  return keep;
}

async function syncSpaces(db: Database, spaces: string[], options: SyncOptions, remaining: { pages: number | null }, counts: Counts) {
  let next = 0;
  async function worker() {
    while (true) {
      if (remaining.pages !== null && remaining.pages <= 0) return;
      const space = spaces[next++];
      if (!space) return;
      await syncSpace(db, space, options, remaining, counts);
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, spaces.length) }, () => worker()));
}

function uniqueSpaces(spaces: string[]): string[] {
  return [...new Set(spaces.map(space => space.trim()).filter(Boolean))];
}

function parseSpaceFlags(spaceValues: string[] | undefined, presetValue: string): { preset: string; spaces: string[] } {
  if (spaceValues?.length) {
    return { preset: "explicit", spaces: uniqueSpaces(spaceValues.flatMap(value => value.split(","))) };
  }
  const preset = presetValue.toLowerCase();
  const value = SPACE_PRESETS[preset];
  if (!value) throw new Error(`Unknown --preset ${presetValue}; expected one of ${Object.keys(SPACE_PRESETS).join(", ")}`);
  return { preset, spaces: value === "discover" ? [] : value };
}

function parseExcludeSpaces(values: string[] | undefined): Map<string, string> {
  if (!values) return new Map(Object.entries(EXCLUDED_SPACES));
  return new Map(uniqueSpaces(values.flatMap(v => v.split(","))).map(key => [key, EXCLUDED_SPACES[key] || "excluded with --exclude-space"]));
}

function startRun(db: Database, options: SyncOptions, spaces: string[]): number {
  const result = db.prepare(`
    INSERT INTO sync_runs (started_at, mode, spaces) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, ?)
  `).run(options.full ? "full" : "incremental", spaces.join(","));
  return Number(result.lastInsertRowid);
}

function finishRun(db: Database, runId: number, counts: Counts) {
  db.prepare(`
    UPDATE sync_runs SET finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      pages_seen = ?, pages_fetched = ?, pages_skipped = ?, errors = ?
    WHERE id = ?
  `).run(counts.seen, counts.fetched, counts.skipped, counts.errors, runId);
}

function printHelp() {
  console.log(`
HL7 Confluence Sync

Usage:
  bun run confluence:sync -- [options]

Spaces:
  --preset <name>          wg (default), fhiri, or all (every global space, discovered
                           at run time, except --exclude-space)
  --space <keys>           Comma-separated space keys; repeatable. Overrides --preset
  --exclude-space <keys>   Spaces never crawled (and purged if stored); comma-separated,
                           repeatable; replaces the default list. Default:
                           ${Object.keys(EXCLUDED_SPACES).join(",")}
                           Pass --exclude-space "" for none.

Session (pick one):
  --via-cdp <url>          Issue GETs from a dedicated tab of a running Chromium,
                           e.g. http://localhost:9222. Needed while confluence.hl7.org's
                           WAF rejects non-browser clients. The tab is closed on exit.
  --cookie-from-cdp <url>  Read confluence.hl7.org cookies from a running Chromium over
                           the DevTools protocol (in memory only) and use them with fetch
  --cookie-file <path>     Cookie file. Default: confluence-cookie.txt
  --anonymous              Explicitly allow anonymous scraping

Crawl:
  --db <path>              SQLite database path. Default: exports/community.db (or $COMMUNITY_DB)
  --full                   Full manifest scan; marks missing pages deleted
  --incremental            Incremental scan from per-space watermarks (default)
  --since <date/time>      Override incremental lower bound, e.g. 2026-05-20 or "2026-05-20 09:00"
  --overlap-days <n>       Incremental overlap days. Default: ${DEFAULT_OVERLAP_DAYS}
  --limit-pages <n>        Stop after N manifest pages; useful for tests
  --skip-comments, --skip-attachments, --skip-templates
  --fetch-export-view      Also fetch body.export_view (one request per page)
  --no-raw                 Do not keep the raw archive
  --reprocess-skipped      Recompute text/refs for version-matched pages
  --concurrency <n>        Max requests in flight (and spaces in parallel). Default: ${DEFAULT_CONCURRENCY}
  --request-delay-ms <n>   Minimum gap between request starts. Default: ${DEFAULT_REQUEST_DELAY_MS}
  --help                   Show this help

Examples:
  bun run confluence:sync -- --preset all --full --via-cdp http://localhost:9222
  bun run confluence:sync -- --preset all --via-cdp http://localhost:9222
  bun run confluence:sync -- --space FHIRI --limit-pages 25 --via-cdp http://localhost:9222
`);
}

async function main() {
  const args = Bun.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  const { values } = parseArgs({
    args,
    options: {
      "exclude-space": { type: "string", multiple: true },
      anonymous: { type: "boolean", default: false },
      db: { type: "string", default: DEFAULT_DB_PATH },
      concurrency: { type: "string", default: String(DEFAULT_CONCURRENCY) },
      "cookie-file": { type: "string" },
      "cookie-from-cdp": { type: "string" },
      "via-cdp": { type: "string" },
      full: { type: "boolean", default: false },
      incremental: { type: "boolean", default: false },
      "fetch-export-view": { type: "boolean", default: false },
      "no-raw": { type: "boolean", default: false },
      "limit-pages": { type: "string" },
      "overlap-days": { type: "string", default: String(DEFAULT_OVERLAP_DAYS) },
      "request-delay-ms": { type: "string", default: String(DEFAULT_REQUEST_DELAY_MS) },
      "reprocess-skipped": { type: "boolean", default: false },
      "skip-comments": { type: "boolean", default: false },
      "skip-attachments": { type: "boolean", default: false },
      "skip-templates": { type: "boolean", default: false },
      preset: { type: "string", default: DEFAULT_PRESET },
      since: { type: "string" },
      space: { type: "string", multiple: true },
    },
    allowPositionals: true,
  });

  const { preset, spaces } = parseSpaceFlags(values.space as string[] | undefined, values.preset as string);
  const options: SyncOptions = {
    excludeSpaces: parseExcludeSpaces(values["exclude-space"] as string[] | undefined),
    anonymous: values.anonymous as boolean,
    concurrency: Number.parseInt(values.concurrency as string, 10),
    dbPath: values.db as string,
    fetchExportView: values["fetch-export-view"] as boolean,
    full: values.full as boolean,
    limitPages: values["limit-pages"] ? Number.parseInt(values["limit-pages"] as string, 10) : undefined,
    overlapDays: Number.parseInt(values["overlap-days"] as string, 10),
    preset,
    reprocessSkipped: values["reprocess-skipped"] as boolean,
    since: values.since as string | undefined,
    skipAttachments: values["skip-attachments"] as boolean,
    skipComments: values["skip-comments"] as boolean,
    skipTemplates: values["skip-templates"] as boolean,
    syncStartedAt: new Date(),
    spaces,
  };
  const requestDelayMs = Number.parseInt(values["request-delay-ms"] as string, 10);

  if (options.limitPages !== undefined && (!Number.isFinite(options.limitPages) || options.limitPages <= 0)) {
    throw new Error("--limit-pages must be a positive integer");
  }
  if (!Number.isFinite(options.concurrency) || options.concurrency < 1 || options.concurrency > 4) {
    throw new Error("--concurrency must be 1-4");
  }
  if (!Number.isFinite(requestDelayMs) || requestDelayMs < 0) throw new Error("--request-delay-ms must be >= 0");

  const cookieFile = values["cookie-file"] as string | undefined;
  const cookies = values["via-cdp"] || values["cookie-from-cdp"] ? undefined : loadCookies(cookieFile);
  if (!options.anonymous && !values["via-cdp"] && !values["cookie-from-cdp"] && !cookies) {
    throw new Error(`Missing Confluence session. Pass --via-cdp or --cookie-from-cdp <devtools url>, or put cookies in ${DEFAULT_COOKIE_FILE} (or --cookie-file).`);
  }
  const transport = await openTransport({
    siteUrl: BASE_URL,
    viaCdp: values["via-cdp"] as string | undefined,
    cookieFromCdp: values["cookie-from-cdp"] as string | undefined,
    cookies,
    cookieSource: cookieFile || DEFAULT_COOKIE_FILE,
    userAgent: USER_AGENT,
    tabStartPath: "/rest/api/space?limit=1",
  });
  pool = new RequestPool(transport, { concurrency: options.concurrency, minGapMs: requestDelayMs });
  // Close the browser tab (and the archive) on Ctrl-C or kill.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      console.error(`\n${signal}: closing.`);
      await transport.close();
      process.exit(130);
    });
  }

  const counts: Counts = { seen: 0, fetched: 0, skipped: 0, excluded: 0, comments: 0, attachments: 0, templates: 0, errors: 0 };
  let db: Database | undefined;
  try {
    await validateAuth(options);
    db = ensureDatabase(options.dbPath);
    if (!values["no-raw"]) raw = new RawStore(db);
    const crawlSpaces = await resolveSpaces(db, options);
    const runId = startRun(db, options, crawlSpaces);
    const remaining = { pages: options.limitPages ?? null };
    await syncSpaces(db, crawlSpaces, options, remaining, counts);
    finishRun(db, runId, counts);
    const totals = db.query(`
      SELECT (SELECT COUNT(*) FROM pages WHERE is_deleted = 0) AS pages,
             (SELECT COUNT(*) FROM excluded_pages) AS excluded,
             (SELECT COUNT(*) FROM comments) AS comments,
             (SELECT COUNT(*) FROM attachments) AS attachments,
             (SELECT COUNT(*) FROM templates) AS templates,
             (SELECT COUNT(*) FROM users) AS users
    `).get() as any;
    console.log(`\nRun: ${counts.seen} manifest page(s), ${counts.fetched} fetched, ${counts.skipped} unchanged, ${counts.excluded} excluded (read-restricted), ${counts.comments} comments, ${counts.attachments} attachments, ${counts.templates} templates, ${counts.errors} errors.`);
    console.log(`Database: ${totals.pages} pages, ${totals.excluded} excluded ids, ${totals.comments} comments, ${totals.attachments} attachments, ${totals.templates} templates, ${totals.users} users.`);
  } finally {
    if (db?.inTransaction) db.exec("ROLLBACK");
    if(raw)console.log(raw.summary());
    db?.close();
    console.log(pool.summary());

    await transport.close();
  }
  if (counts.errors > 0) process.exitCode = 1;
}

if(import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
