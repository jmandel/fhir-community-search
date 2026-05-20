/**
 * HL7 Confluence page downloader.
 *
 * Mirrors Confluence pages into SQLite with external-content FTS and extracted
 * references to Jira, Zulip, GitHub, and FHIR URLs.
 */

import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { dirname } from "path";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { parseArgs } from "util";

const BASE_URL = "https://confluence.hl7.org";
const DEFAULT_DB_PATH = process.env.FHIR_CONFLUENCE_DB || new URL("./data.db", import.meta.url).pathname;
const DEFAULT_COOKIE_FILE = "confluence-cookie.txt";
const WG_SPACES = [
  "FHIRI", "FMG", "FHIR", "FCP", "FCPCC", "TSC", "SGB", "ARB", "MnM", "VOC",
  "VMAH", "CONF", "TA", "TSMG", "PUB", "EST", "ITS", "INM", "SEC",
  "PA", "PC", "OO", "SD", "CDS", "CDA", "EHR", "CGW", "HCD", "BRR", "ARD",
  "CIC", "IMIN", "CIMI", "PHAR", "PHWG", "HSS", "MH", "LHS",
];
const SPACE_PRESETS: Record<string, string[]> = {
  fhiri: ["FHIRI"],
  wg: WG_SPACES,
};
const DEFAULT_PRESET = "wg";
const DEFAULT_SPACES = SPACE_PRESETS[DEFAULT_PRESET];
const DEFAULT_PAGE_LIMIT = 200;
const BODY_SEARCH_PAGE_LIMIT = 50;
const DEFAULT_OVERLAP_DAYS = 2;
const DEFAULT_REQUEST_DELAY_MS = 100;

interface SyncOptions {
  anonymous: boolean;
  cookies?: string;
  concurrency: number;
  dbPath: string;
  fetchExportView: boolean;
  full: boolean;
  keepRawJson: boolean;
  limitPages?: number;
  overlapDays: number;
  reprocessSkipped: boolean;
  requestDelayMs: number;
  since?: string;
  syncStartedAt: Date;
  spaces: string[];
}

interface ApiPage {
  id: string;
  title: string;
  status?: string;
  type?: string;
  space?: { key?: string; name?: string };
  version?: { number?: number; when?: string; by?: { displayName?: string; username?: string } };
  ancestors?: Array<{ id: string; title: string }>;
  metadata?: { labels?: { results?: Array<{ name?: string; label?: string }> } };
  body?: { storage?: { value?: string }; export_view?: { value?: string } };
  _links?: { webui?: string };
}

interface RefRow {
  type: string;
  value: string;
  url: string;
  context: string;
}

interface LocalPageState {
  version: number | null;
  hasBody: boolean;
}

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

function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

async function apiGet(path: string, params: Record<string, string>, cookies?: string): Promise<any> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  let lastError = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url.toString(), {
      headers: {
        Accept: "application/json",
        ...(cookies ? { Cookie: cookies } : {}),
        "User-Agent": "fhir-community-search-confluence/0.1",
      },
    });

    if (response.ok) return response.json();

    const text = await response.text();
    lastError = `HTTP ${response.status}: ${text.slice(0, 300)}`;
    if (![429, 500, 502, 503, 504].includes(response.status)) break;

    const retryAfter = Number(response.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter)
      ? retryAfter * 1000
      : Math.min(20_000, 750 * 2 ** attempt) + Math.floor(Math.random() * 250);
    await sleep(delay);
  }

  throw new Error(lastError);
}

async function validateAuth(options: SyncOptions): Promise<void> {
  if (options.anonymous) {
    console.log("Running in explicit anonymous mode.");
    return;
  }

  if (!options.cookies) {
    throw new Error(`Missing Confluence cookies. Put active cookies in ${DEFAULT_COOKIE_FILE} or pass --cookie-file.`);
  }

  const user = await apiGet("/rest/api/user/current", {}, options.cookies);
  const displayName = user.displayName || user.name || user.username || "";
  if (!displayName || displayName.toLowerCase() === "anonymous") {
    throw new Error("Confluence cookie did not authenticate; refusing to scrape as anonymous.");
  }

  console.log(`Authenticated to Confluence as ${displayName}`);
}

function ensureDatabase(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");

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
    CREATE INDEX IF NOT EXISTS idx_page_refs_value ON page_refs(ref_type, ref_value);
  `);

  const pageCount = db.query("SELECT COUNT(*) AS cnt FROM pages").get() as any;
  const ftsCount = db.query("SELECT COUNT(*) AS cnt FROM pages_fts").get() as any;
  if (pageCount.cnt !== ftsCount.cnt) {
    console.log(`Rebuilding Confluence FTS (${ftsCount.cnt} indexed rows for ${pageCount.cnt} pages)...`);
    db.exec("INSERT INTO pages_fts(pages_fts) VALUES('rebuild')");
  }

  return db;
}

function labelsFor(page: ApiPage): string[] {
  return (page.metadata?.labels?.results || [])
    .map(label => label.name || label.label)
    .filter((label): label is string => Boolean(label));
}

function ancestorsFor(page: ApiPage): Array<{ id: string; title: string }> {
  return page.ancestors || [];
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };

  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => named[name.toLowerCase()] ?? match);
}

function stripMarkup(fragment: string): string {
  return decodeEntities(fragment)
    .replace(/<ri:page\b[^>]*\bri:content-title="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<ri:url\b[^>]*\bri:value="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, " $2 $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function macroParams(body: string): Map<string, string> {
  const params = new Map<string, string>();
  body.replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>([\s\S]*?)<\/ac:parameter>/gi, (_, name, value) => {
    params.set(String(name).toLowerCase(), stripMarkup(value));
    return "";
  });
  return params;
}

function simplifyTaskMacro(body: string): string {
  const status = stripMarkup(body.match(/<ac:task-status\b[^>]*>([\s\S]*?)<\/ac:task-status>/i)?.[1] || "");
  const taskBody = stripMarkup(body.match(/<ac:task-body\b[^>]*>([\s\S]*?)<\/ac:task-body>/i)?.[1] || body);
  const token = status ? `[task:${status}]` : "[task]";
  return ` ${token} ${taskBody} `;
}

function simplifyStructuredMacro(match: string, attrs: string, body: string): string {
  const macroName = attrs.match(/\bac:name="([^"]+)"/i)?.[1]?.toLowerCase() || "unknown";
  const params = macroParams(body);
  const bodyWithoutParams = body.replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>[\s\S]*?<\/ac:parameter>/gi, " ");
  const bodyText = stripMarkup(bodyWithoutParams);

  if (macroName === "jira") {
    const keys = new Set<string>();
    for (const value of [params.get("key"), params.get("keys"), bodyText]) {
      for (const key of (value || "").match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || []) {
        keys.add(key.toUpperCase());
      }
    }
    return keys.size ? ` ${[...keys].map(key => `jira:${key}`).join(" ")} ` : " [macro:jira] ";
  }

  if (macroName === "jiraissues") {
    const jql = params.get("jqlquery") || params.get("jql") || "";
    const keys = [...new Set((jql.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || []).map(key => key.toUpperCase()))];
    return keys.length ? ` ${keys.map(key => `jira:${key}`).join(" ")} ` : " [macro:jiraissues] ";
  }

  if (macroName === "status") {
    const title = params.get("title") || bodyText;
    return title ? ` [status:${title}] ` : " [status] ";
  }

  if (["attachments", "children", "contentbylabel", "pagetree", "recently-updated", "toc", "view-file"].includes(macroName)) {
    return ` [macro:${macroName}] `;
  }

  if (["info", "note", "panel", "tip", "warning"].includes(macroName)) {
    const title = params.get("title");
    return ` ${title ? `[${macroName}:${title}] ` : `[${macroName}] `}${bodyText} `;
  }

  const meaningfulParams = [...params.entries()]
    .filter(([name, value]) => value && !["server", "serverid"].includes(name))
    .map(([name, value]) => `${name}: ${value}`);
  const text = [...meaningfulParams, bodyText].filter(Boolean).join(" ");
  return ` [macro:${macroName}] ${text} `;
}

function normalizeBody(storageHtml: string): string {
  return storageHtml
    .replace(/<ac:task\b[^>]*>([\s\S]*?)<\/ac:task>/gi, (_, body) => simplifyTaskMacro(body))
    .replace(/<ac:structured-macro\b([^>]*)>([\s\S]*?)<\/ac:structured-macro>/gi, simplifyStructuredMacro)
    .replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>([\s\S]*?)<\/ac:parameter>/gi, " $2 ")
    .replace(/<ri:page\b[^>]*\bri:content-title="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<ri:url\b[^>]*\bri:value="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, " $2 $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[String(name).toLowerCase()] ?? match))
    .replace(/\s+/g, " ")
    .trim();
}

function classifyPage(title: string, labels: string[], ancestors: Array<{ title: string }>): string {
  const haystack = `${title} ${labels.join(" ")} ${ancestors.map(a => a.title).join(" ")}`.toLowerCase();

  if (haystack.includes("publication request") || haystack.includes("publication-requests")) {
    return "publication-request";
  }
  if (/\b(minutes?|agenda\s*\/\s*minutes?|conference call|wgm minutes?)\b/.test(haystack)) {
    return "minutes";
  }
  if (/\b(agenda|wgm)\b/.test(haystack)) {
    return "agenda";
  }
  if (/\b(charter|policy|process|governance|voting|mission)\b/.test(haystack)) {
    return "policy";
  }
  if (/\b(project|proposal|design|mapping|workflow|questionnaire|profile|implementation guide)\b/.test(haystack)) {
    return "project";
  }

  return "other";
}

function hashContent(...parts: Array<string | undefined>): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part || "");
  return hash.digest("hex");
}

function contextFor(text: string, start: number, length: number): string {
  const left = Math.max(0, start - 90);
  const right = Math.min(text.length, start + length + 90);
  return text.slice(left, right).replace(/\s+/g, " ").trim();
}

function addMatches(refs: Map<string, RefRow>, text: string, type: string, regex: RegExp, valueTransform = (v: string) => v) {
  for (const match of text.matchAll(regex)) {
    const raw = match[0].replace(/[),.;\]]+$/, "");
    const value = valueTransform(raw);
    const key = `${type}\0${value}\0${type === "jira" || type === "package" ? "" : raw}`;
    if (!refs.has(key)) {
      refs.set(key, {
        type,
        value,
        url: type === "jira" ? `https://jira.hl7.org/browse/${value}` : type === "package" ? "" : raw,
        context: contextFor(text, match.index || 0, raw.length),
      });
    }
  }
}

function extractRefs(page: ApiPage, plainText: string): RefRow[] {
  const refs = new Map<string, RefRow>();
  const text = [
    page.title,
    page._links?.webui ? `${BASE_URL}${page._links.webui}` : "",
    plainText,
    page.body?.storage?.value || "",
    page.body?.export_view?.value || "",
  ].join("\n");

  addMatches(refs, text, "jira", /\b(?!(?:UTF|ISO|SHA|RFC|HTTP|TLS|XML|JSON|HTML|ASCII|URL)-)[A-Z][A-Z0-9]+-\d+\b/g, value => value.toUpperCase());
  addMatches(refs, text, "zulip", /https?:\/\/chat\.fhir\.org\/[^\s<>"')]+/g);
  addMatches(refs, text, "github", /https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues|commit|compare)\/[^\s<>"')]+/g);
  addMatches(refs, text, "fhir-url", /https?:\/\/(?:www\.)?(?:hl7\.org\/fhir|build\.fhir\.org)[^\s<>"')]+/g);
  addMatches(refs, text, "confluence", /https?:\/\/confluence\.hl7\.org\/[^\s<>"')]+/g);
  addMatches(refs, text, "package", /\bhl7\.(?!org\b)[a-z0-9]+(?:\.[a-z0-9][a-z0-9-]+){2,}\b/gi, value => value.toLowerCase());

  return [...refs.values()];
}

function upsertPage(db: Database, page: ApiPage, seenAt: string, options: SyncOptions) {
  const id = Number(page.id);
  const labels = labelsFor(page);
  const ancestors = ancestorsFor(page);
  const parent = ancestors[ancestors.length - 1];
  const storage = page.body?.storage?.value || "";
  const exportView = page.body?.export_view?.value || null;
  const plainText = normalizeBody(storage || exportView || "");
  const pageKind = classifyPage(page.title, labels, ancestors);
  const url = page._links?.webui ? `${BASE_URL}${page._links.webui}` : `${BASE_URL}/pages/viewpage.action?pageId=${page.id}`;

  db.prepare(`
    INSERT INTO pages (
      id, space_key, space_name, title, page_kind, status, version_number, version_when, version_by,
      url, parent_id, parent_title, ancestors_json, ancestors_text, labels_json, labels_text,
      body_storage, body_export_view, plain_text, raw_json, content_hash, is_deleted, last_seen_at, fetched_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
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
      fetched_at = excluded.fetched_at
  `).run(
    id,
    page.space?.key || "",
    page.space?.name || "",
    page.title,
    pageKind,
    page.status || null,
    page.version?.number || null,
    page.version?.when || null,
    page.version?.by?.displayName || page.version?.by?.username || null,
    url,
    parent?.id ? Number(parent.id) : null,
    parent?.title || null,
    JSON.stringify(ancestors),
    ancestors.map(a => a.title).join(" > "),
    JSON.stringify(labels),
    labels.join(" "),
    storage || null,
    exportView,
    plainText,
    options.keepRawJson ? JSON.stringify(page) : null,
    hashContent(page.title, storage, exportView || ""),
    seenAt,
  );

  const refs = extractRefs(page, plainText);
  db.prepare("DELETE FROM page_refs WHERE page_id = ?").run(id);
  const insertRef = db.prepare(`
    INSERT OR IGNORE INTO page_refs (page_id, ref_type, ref_value, url, context)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const ref of refs) {
    insertRef.run(id, ref.type, ref.value, ref.url, ref.context);
  }
}

function parseJsonArray(value: string | null | undefined): any[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function storedPageToApi(row: any): ApiPage {
  const labels = parseJsonArray(row.labels_json).map(String);
  const ancestors = parseJsonArray(row.ancestors_json);
  const webui = typeof row.url === "string" && row.url.startsWith(BASE_URL)
    ? row.url.slice(BASE_URL.length)
    : undefined;

  return {
    id: String(row.id),
    title: row.title,
    status: row.status,
    space: { key: row.space_key, name: row.space_name },
    version: {
      number: row.version_number,
      when: row.version_when,
      by: row.version_by ? { displayName: row.version_by } : undefined,
    },
    ancestors,
    metadata: { labels: { results: labels.map(name => ({ name })) } },
    body: {
      storage: { value: row.body_storage || "" },
      export_view: row.body_export_view ? { value: row.body_export_view } : undefined,
    },
    _links: webui ? { webui } : undefined,
  };
}

function reprocessStoredPage(db: Database, id: string, seenAt: string) {
  const row = db.query("SELECT * FROM pages WHERE id = ?").get(Number(id)) as any;
  if (!row?.body_storage && !row?.body_export_view) return;

  const page = storedPageToApi(row);
  const labels = labelsFor(page);
  const ancestors = ancestorsFor(page);
  const storage = page.body?.storage?.value || "";
  const exportView = page.body?.export_view?.value || "";
  const plainText = normalizeBody(storage || exportView || "");
  const pageKind = classifyPage(page.title, labels, ancestors);

  db.prepare(`
    UPDATE pages
    SET page_kind = ?,
        ancestors_text = ?,
        labels_text = ?,
        plain_text = ?,
        content_hash = ?,
        last_seen_at = ?
    WHERE id = ?
  `).run(
    pageKind,
    ancestors.map(a => a.title).join(" > "),
    labels.join(" "),
    plainText,
    hashContent(page.title, storage, exportView),
    seenAt,
    Number(id),
  );

  db.prepare("DELETE FROM page_refs WHERE page_id = ?").run(Number(id));
  const insertRef = db.prepare(`
    INSERT OR IGNORE INTO page_refs (page_id, ref_type, ref_value, url, context)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const ref of extractRefs(page, plainText)) {
    insertRef.run(Number(id), ref.type, ref.value, ref.url, ref.context);
  }
}

function touchManifestPage(db: Database, page: ApiPage, seenAt: string, reprocess = false) {
  const id = Number(page.id);
  const labels = labelsFor(page);
  const url = page._links?.webui ? `${BASE_URL}${page._links.webui}` : `${BASE_URL}/pages/viewpage.action?pageId=${page.id}`;
  db.prepare(`
    UPDATE pages
    SET space_key = ?, space_name = ?, title = ?, status = ?, version_number = ?, version_when = ?,
        version_by = ?, url = ?, labels_json = ?, labels_text = ?, is_deleted = 0, last_seen_at = ?
    WHERE id = ?
  `).run(
    page.space?.key || "",
    page.space?.name || "",
    page.title,
    page.status || null,
    page.version?.number || null,
    page.version?.when || null,
    page.version?.by?.displayName || page.version?.by?.username || null,
    url,
    JSON.stringify(labels),
    labels.join(" "),
    seenAt,
    id,
  );
  if (reprocess) reprocessStoredPage(db, page.id, seenAt);
}

function getLocalPageState(db: Database, id: string): LocalPageState | null {
  const row = db.query("SELECT version_number, body_storage, body_export_view FROM pages WHERE id = ?").get(Number(id)) as any;
  if (!row) return null;
  return {
    version: typeof row.version_number === "number" ? row.version_number : null,
    hasBody: Boolean(row.body_storage || row.body_export_view),
  };
}

function parseConfluenceDate(value: string): Date {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const date = new Date(trimmed);
    if (!Number.isNaN(date.getTime())) return date;
  }

  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!match) {
    throw new Error(`Invalid Confluence CQL date/time: ${value}`);
  }
  const [, year, month, day, hour = "00", minute = "00"] = match;
  return new Date(Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  ));
}

function formatCqlDateTime(value: string | Date): string {
  const date = typeof value === "string" ? parseConfluenceDate(value) : value;
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid Confluence CQL date/time: ${value}`);
  }
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function subtractDays(dateText: string, days: number): string {
  const date = parseConfluenceDate(dateText);
  date.setUTCDate(date.getUTCDate() - days);
  return formatCqlDateTime(date);
}

function getWatermarkStart(db: Database, space: string, overlapDays: number): string | null {
  const spaceRow = db.query("SELECT watermark_date FROM spaces WHERE space_key = ?").get(space) as any;
  const raw = spaceRow?.watermark_date;
  if (raw) return subtractDays(raw, overlapDays);

  const pageRow = db.query("SELECT MAX(version_when) AS max_when FROM pages WHERE space_key = ?").get(space) as any;
  if (pageRow?.max_when) return subtractDays(pageRow.max_when, overlapDays);

  return null;
}

function cqlFor(space: string, since?: string, until?: string): string {
  const clauses = [`space=${space}`, "type=page"];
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

async function fetchBody(pageId: string, options: SyncOptions): Promise<ApiPage> {
  const expand = [
    "body.storage",
    ...(options.fetchExportView ? ["body.export_view"] : []),
    "version",
    "ancestors",
    "space",
    "metadata.labels",
  ].join(",");
  return apiGet(`/rest/api/content/${encodeURIComponent(pageId)}`, { expand }, options.cookies);
}

function startRun(db: Database, options: SyncOptions): number {
  const result = db.prepare(`
    INSERT INTO sync_runs (started_at, mode, spaces)
    VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, ?)
  `).run(options.full ? "full" : "incremental", options.spaces.join(","));
  return Number(result.lastInsertRowid);
}

function finishRun(db: Database, runId: number, counts: { seen: number; fetched: number; skipped: number; errors: number }) {
  db.prepare(`
    UPDATE sync_runs
    SET finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        pages_seen = ?,
        pages_fetched = ?,
        pages_skipped = ?,
        errors = ?
    WHERE id = ?
  `).run(counts.seen, counts.fetched, counts.skipped, counts.errors, runId);
}

function upsertSpace(db: Database, page: ApiPage, watermark?: string, full = false) {
  db.prepare(`
    INSERT INTO spaces (
      space_key, name, default_included, watermark_date, last_manifest_sync_at,
      last_successful_sync_at, last_full_scan_at, page_count
    )
    VALUES (?, ?, 1, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
            (SELECT COUNT(*) FROM pages WHERE space_key = ? AND is_deleted = 0))
    ON CONFLICT(space_key) DO UPDATE SET
      name = COALESCE(excluded.name, spaces.name),
      watermark_date = COALESCE(excluded.watermark_date, spaces.watermark_date),
      last_manifest_sync_at = excluded.last_manifest_sync_at,
      last_successful_sync_at = excluded.last_successful_sync_at,
      last_full_scan_at = CASE WHEN ? THEN excluded.last_full_scan_at ELSE spaces.last_full_scan_at END,
      page_count = excluded.page_count
  `).run(
    page.space?.key || "",
    page.space?.name || "",
    watermark || null,
    full ? 1 : 0,
    page.space?.key || "",
    full ? 1 : 0,
  );
}

async function syncSpace(
  db: Database,
  space: string,
  options: SyncOptions,
  remaining: { pages: number | null },
  counts: { seen: number; fetched: number; skipped: number; errors: number },
) {
  const seenAt = new Date().toISOString();
  const since = options.since
    ? formatCqlDateTime(options.since)
    : (!options.full ? getWatermarkStart(db, space, options.overlapDays) || undefined : undefined);
  const until = !options.full ? formatCqlDateTime(options.syncStartedAt) : undefined;
  const cql = cqlFor(space, since, until);
  let start = 0;
  let maxVersionWhen: string | undefined;
  let lastPageForSpace: ApiPage | undefined;

  console.log(`\n${space}: manifest query ${describeCqlWindow(since, until)}`);

  while (remaining.pages === null || remaining.pages > 0) {
    const useBodySearch = !since && !options.fetchExportView;
    const pageLimit = useBodySearch ? BODY_SEARCH_PAGE_LIMIT : DEFAULT_PAGE_LIMIT;
    const manifest = await apiGet("/rest/api/content/search", {
      cql,
      limit: String(pageLimit),
      start: String(start),
      expand: useBodySearch
        ? "body.storage,version,ancestors,space,metadata.labels"
        : "version,space,metadata.labels",
    }, options.cookies);

    const results = (manifest.results || []) as ApiPage[];
    if (results.length === 0) break;

    for (const manifestPage of results) {
      if (remaining.pages !== null && remaining.pages <= 0) break;
      counts.seen++;
      remaining.pages = remaining.pages === null ? null : remaining.pages - 1;
      lastPageForSpace = manifestPage;

      if (manifestPage.version?.when && (!maxVersionWhen || manifestPage.version.when > maxVersionWhen)) {
        maxVersionWhen = manifestPage.version.when;
      }

      const remoteVersion = manifestPage.version?.number || null;
      const local = getLocalPageState(db, manifestPage.id);
      if (local && local.hasBody && remoteVersion === local.version) {
        touchManifestPage(db, manifestPage, seenAt, options.reprocessSkipped);
        counts.skipped++;
        continue;
      }

      try {
        const bodyInManifest = Boolean(manifestPage.body?.storage?.value);
        const bodyPage = bodyInManifest ? manifestPage : await fetchBody(manifestPage.id, options);
        db.exec("BEGIN");
        upsertPage(db, bodyPage, seenAt, options);
        db.exec("COMMIT");
        counts.fetched++;
        if (!bodyInManifest && options.requestDelayMs > 0) {
          await sleep(options.requestDelayMs);
        }
      } catch (error: any) {
        if (db.inTransaction) db.exec("ROLLBACK");
        if (/HTTP 40[13]/.test(error.message)) throw error;
        counts.errors++;
        console.warn(`  ${manifestPage.id}: ${error.message}`);
      }

      if ((counts.fetched + counts.skipped) % 10 === 0) {
        process.stdout.write(`\r  seen ${counts.seen}, fetched ${counts.fetched}, skipped ${counts.skipped}, errors ${counts.errors}`);
      }
    }

    if (!manifest._links?.next || results.length < pageLimit) break;
    start += results.length;
    if (useBodySearch && options.requestDelayMs > 0) {
      await sleep(options.requestDelayMs);
    }
  }

  if (lastPageForSpace) {
    upsertSpace(db, lastPageForSpace, maxVersionWhen ? formatCqlDateTime(maxVersionWhen) : undefined, options.full);
  }

  if (options.full && remaining.pages === null) {
    const result = db.prepare("UPDATE pages SET is_deleted = 1 WHERE space_key = ? AND last_seen_at <> ?").run(space, seenAt) as any;
    if (result.changes) console.log(`\n  marked ${result.changes} missing page(s) deleted`);
  }

  console.log(`\r  seen ${counts.seen}, fetched ${counts.fetched}, skipped ${counts.skipped}, errors ${counts.errors}`);
}

async function syncSpaces(
  db: Database,
  options: SyncOptions,
  remaining: { pages: number | null },
  counts: { seen: number; fetched: number; skipped: number; errors: number },
) {
  let nextSpace = 0;
  const workerCount = Math.min(options.concurrency, options.spaces.length);

  async function worker() {
    while (true) {
      if (remaining.pages !== null && remaining.pages <= 0) return;
      const space = options.spaces[nextSpace++];
      if (!space) return;
      await syncSpace(db, space, options, remaining, counts);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

function uniqueSpaces(spaces: string[]): string[] {
  return [...new Set(spaces.map(space => space.trim()).filter(Boolean))];
}

function parseSpaceFlags(spaceValues: string | string[] | undefined, presetValue: string | undefined): string[] {
  if (!spaceValues) {
    const preset = (presetValue || DEFAULT_PRESET).toLowerCase();
    if (!SPACE_PRESETS[preset]) {
      throw new Error(`Unknown --preset ${presetValue}; expected one of ${Object.keys(SPACE_PRESETS).join(", ")}`);
    }
    return SPACE_PRESETS[preset];
  }
  const values = Array.isArray(spaceValues) ? spaceValues : [spaceValues];
  const spaces = uniqueSpaces(values.flatMap(value => value.split(",")));
  return spaces.length ? spaces : DEFAULT_SPACES;
}

function printHelp() {
  console.log(`
HL7 Confluence Sync

Usage:
  bun run confluence:sync -- [options]

Options:
  --preset <name>         Space preset when --space is omitted: wg or fhiri. Default: wg
  --space <keys>          Comma-separated space keys; repeatable. Overrides --preset
  --db <path>             SQLite database path. Default: confluence/data.db
  --cookie-file <path>    Cookie file. Default: confluence-cookie.txt
  --anonymous             Explicitly allow anonymous scraping
  --full                  Full manifest scan; may mark missing pages deleted
  --incremental           Incremental scan (default)
  --since <date/time>     Override incremental CQL lower bound, e.g. 2026-05-20 or "2026-05-20 09:00"
  --overlap-days <n>      Incremental overlap days. Default: 2
  --limit-pages <n>       Stop after N manifest pages; useful for tests
  --fetch-export-view     Also fetch body.export_view when available
  --keep-raw-json         Store raw Confluence API payloads for local debugging
  --request-delay-ms <n>  Delay after each Confluence HTTP request. Default: 100
  --reprocess-skipped     Recompute text/refs for version-matched pages
  --concurrency <n>       Number of spaces to crawl in parallel. Default: 1
  --help                  Show this help

Examples:
  bun run confluence:sync -- --space FHIRI --limit-pages 25
  bun run confluence:sync -- --preset wg --full
  bun run confluence:sync -- --space FHIRI,FMG --since 2026-05-01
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
      anonymous: { type: "boolean", default: false },
      db: { type: "string", default: DEFAULT_DB_PATH },
      concurrency: { type: "string", default: "1" },
      "cookie-file": { type: "string" },
      full: { type: "boolean", default: false },
      incremental: { type: "boolean", default: false },
      "fetch-export-view": { type: "boolean", default: false },
      "keep-raw-json": { type: "boolean", default: false },
      "limit-pages": { type: "string" },
      "overlap-days": { type: "string", default: String(DEFAULT_OVERLAP_DAYS) },
      "request-delay-ms": { type: "string", default: String(DEFAULT_REQUEST_DELAY_MS) },
      "reprocess-skipped": { type: "boolean", default: false },
      preset: { type: "string", default: DEFAULT_PRESET },
      since: { type: "string" },
      space: { type: "string", multiple: true },
    },
    allowPositionals: true,
  });

  const dbPath = values.db as string;
  const options: SyncOptions = {
    anonymous: values.anonymous as boolean,
    concurrency: Number.parseInt(values.concurrency as string, 10),
    cookies: loadCookies(values["cookie-file"] as string | undefined),
    dbPath,
    fetchExportView: values["fetch-export-view"] as boolean,
    full: values.full as boolean,
    keepRawJson: values["keep-raw-json"] as boolean,
    limitPages: values["limit-pages"] ? Number.parseInt(values["limit-pages"] as string, 10) : undefined,
    overlapDays: Number.parseInt(values["overlap-days"] as string, 10),
    reprocessSkipped: values["reprocess-skipped"] as boolean,
    requestDelayMs: Number.parseInt(values["request-delay-ms"] as string, 10),
    since: values.since as string | undefined,
    syncStartedAt: new Date(),
    spaces: parseSpaceFlags(values.space as string[] | undefined, values.preset as string | undefined),
  };

  if (options.limitPages !== undefined && (!Number.isFinite(options.limitPages) || options.limitPages <= 0)) {
    throw new Error("--limit-pages must be a positive integer");
  }
  if (!Number.isFinite(options.concurrency) || options.concurrency < 1) {
    throw new Error("--concurrency must be a positive integer");
  }

  await validateAuth(options);
  const db = ensureDatabase(dbPath);
  const runId = startRun(db, options);
  const counts = { seen: 0, fetched: 0, skipped: 0, errors: 0 };
  const remaining = { pages: options.limitPages ?? null };

  try {
    await syncSpaces(db, options, remaining, counts);
    finishRun(db, runId, counts);
  } finally {
    db.close();
  }

  console.log(`\nSynced ${counts.seen} manifest page(s): ${counts.fetched} fetched, ${counts.skipped} skipped, ${counts.errors} errors.`);
  if (counts.errors > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
