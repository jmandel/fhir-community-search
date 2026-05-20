/**
 * FHIR Jira Issue Downloader
 * 
 * Downloads all FHIR specification issues from jira.hl7.org and stores them
 * as JSON documents in SQLite with full-text search indexes.
 * 
 * Usage:
 *   bun run jira/download.ts --cookie "JSESSIONID=xxx; seraph.rememberme.cookie=xxx"
 *   bun run jira/download.ts --cookie-file jira-cookie.txt
 *   bun run jira/download.ts --resume
 *   bun run jira/download.ts --incremental
 */

import { Database } from "bun:sqlite";
import { parseArgs } from "util";
import { existsSync } from "fs";

const BASE_URL = "https://jira.hl7.org/rest/api/2/search";
const ISSUE_URL = "https://jira.hl7.org/rest/api/2/issue";
const MYSELF_URL = "https://jira.hl7.org/rest/api/2/myself";
const DEFAULT_OVERLAP_HOURS = 2;
const DEFAULT_COOKIE_FILES = ["jira-cookie.txt", "cookies.txt"];

// Fetch all fields plus issuelinks (not included in *all for some reason)
const FIELDS = "*all,issuelinks";
const STATE_JIRA_WATERMARK = "jira.last_successful_updated_at";
const STATE_JIRA_LAST_RUN = "jira.last_run_started_at";

interface JiraIssue {
  key: string;
  id: string;
  fields: Record<string, any>;
}

interface SearchResponse {
  startAt: number;
  maxResults: number;
  total: number;
  issues: JiraIssue[];
  names?: Record<string, string>;
}

interface CommentPage {
  startAt: number;
  maxResults: number;
  total: number;
  comments: any[];
}

interface JiraUser {
  timeZone?: string;
}

// Map Jira custom field IDs to semantic names
const FIELD_MAP: Record<string, string> = {
  // Ballot & Voting
  "customfield_10902": "selected_ballot",
  "customfield_11402": "grouping",
  "customfield_10510": "resolution_vote",
  "customfield_10525": "vote_date",
  
  // Spec Categorization
  "customfield_11302": "specification",
  "customfield_11808": "raised_in_version",
  "customfield_11807": "applied_for_version",
  "customfield_11400": "work_group",
  "customfield_11300": "related_artifacts",
  
  // Resolution Details
  "customfield_10618": "resolution_description",
  "customfield_10512": "change_category",
  "customfield_10511": "change_impact",
  "customfield_10702": "outstanding_negatives",
  "customfield_10704": "pre_applied",
  
  // Links & References
  "customfield_10612": "related_url",
  "customfield_11301": "related_pages",
  "customfield_10518": "related_sections",
  "customfield_14905": "related_issues",
  "customfield_14909": "duplicate_of",
  
  // Participation
  "customfield_11000": "in_person_requested_by",
};

// Fields to skip (system/UI/junk)
const SKIP_FIELDS = new Set([
  "customfield_11200",  // Development - internal Jira stuff
  "customfield_14904",  // Block Vote - HTML link, redundant
  "customfield_14600",  // emaildomainsearcher
  "customfield_10000",  // Rank
  "customfield_10500",  // issueFunction
  "customfield_10001",  // Sprint
  "customfield_10002",  // Epic Link
  "customfield_14000",  // Flagged
  "customfield_14400",  // Team
  "customfield_14401",  // Parent Link
  "customfield_14402",  // Target start
  "customfield_14403",  // Target end
  "customfield_14404",  // Original story points
  "customfield_11401",  // Scheduling
  "customfield_11101",  // Message - Vote Negative
  "customfield_11102",  // Message - Vote Affirmative
  "customfield_11103",  // Message - Issue Guidance Comment
  "customfield_11105",  // Message - Issue Guidance Technical Correction
  "customfield_11106",  // Message - Issue Guidance Change Request
  "customfield_11600",  // Message - Vote Remove
  "customfield_11601",  // Message - Vote Withdraw
  "customfield_11602",  // Message - Vote Retract
  "customfield_11800",  // Message - Transition Reopen
  "customfield_11801",  // Message - Transition Non-duplicate
  "customfield_11803",  // Message - Transition Duplicate
  "customfield_14906",  // Message - Manage related issues
  "customfield_14907",  // Duplicate Voted Issue
  "customfield_14908",  // Message - Transition Voted Duplicate
  "workratio",
  "watches",
  "lastViewed",
  "archiveddate",
  "archivedby",
  "project",  // Always FHIR
]);

function parseCookies(cookieStr: string): string {
  let input = cookieStr.trim();

  // Accept browser "Copy as cURL" output, a Cookie: header line, or a raw cookie header.
  const curlCookieMatch =
    input.match(/(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/) ||
    input.match(/(?:^|\s)(?:-b|--cookie)\s+([^\s\\]+)/);
  if (curlCookieMatch) {
    input = curlCookieMatch[2] || curlCookieMatch[1];
  } else {
    const headerMatch = input.match(/(?:^|\r?\n)\s*Cookie:\s*([^\r\n]+)/i);
    if (headerMatch) input = headerMatch[1];
  }

  return input.replace(/\\\r?\n/g, " ").trim();
}

async function fetchBatch(
  startAt: number,
  cookies: string,
  jql: string,
  maxResults = 100
): Promise<SearchResponse> {
  const params = new URLSearchParams({
    jql,
    startAt: startAt.toString(),
    maxResults: maxResults.toString(),
    fields: FIELDS,
    expand: "names",
  });

  const response = await fetch(`${BASE_URL}?${params}`, {
    headers: {
      Accept: "application/json",
      Cookie: cookies,
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  return response.json();
}

async function fetchJiraUserTimeZone(cookies: string): Promise<string> {
  const response = await fetch(MYSELF_URL, {
    headers: {
      Accept: "application/json",
      Cookie: cookies,
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Could not determine Jira user timezone: HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  const user = (await response.json()) as JiraUser;
  if (!user.timeZone) {
    throw new Error("Could not determine Jira user timezone: /myself returned no timeZone.");
  }

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: user.timeZone }).format(new Date());
  } catch {
    throw new Error(`Could not determine Jira user timezone: invalid timeZone ${JSON.stringify(user.timeZone)}.`);
  }

  return user.timeZone;
}

async function fetchAllComments(
  issueKey: string,
  cookies: string,
  pageSize = 100
): Promise<any[]> {
  const comments: any[] = [];
  let startAt = 0;
  let total = Number.POSITIVE_INFINITY;

  while (startAt < total) {
    const params = new URLSearchParams({
      startAt: String(startAt),
      maxResults: String(pageSize),
      orderBy: "created",
    });

    const response = await fetch(`${ISSUE_URL}/${encodeURIComponent(issueKey)}/comment?${params}`, {
      headers: {
        Accept: "application/json",
        Cookie: cookies,
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Comment fetch ${issueKey} HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const page = (await response.json()) as CommentPage;
    total = page.total;
    comments.push(...page.comments);

    if (page.comments.length === 0) break;
    startAt += page.comments.length;
  }

  return comments;
}

async function hydratePagedComments(issue: JiraIssue, cookies: string): Promise<JiraIssue> {
  const commentField = issue.fields.comment;
  if (!commentField?.total || !Array.isArray(commentField.comments)) {
    return issue;
  }

  if (commentField.comments.length >= commentField.total) {
    return issue;
  }

  issue.fields.comment = {
    ...commentField,
    comments: await fetchAllComments(issue.key, cookies),
  };
  return issue;
}

/** Extract simple value from Jira field objects */
function extractValue(val: any): any {
  if (val === null || val === undefined) return null;
  
  // Arrays - recursively extract
  if (Array.isArray(val)) {
    const extracted = val.map(v => extractValue(v)).filter(v => v !== null);
    return extracted.length > 0 ? extracted : null;
  }
  
  // Objects with common Jira patterns
  if (typeof val === "object") {
    // Issue reference (for related_issues, duplicate_of)
    if (val.key && val.fields) {
      return {
        key: val.key,
        summary: val.fields.summary,
        status: val.fields.status?.name,
        type: val.fields.issuetype?.name,
      };
    }
    // User object
    if (val.displayName && val.name) {
      return { name: val.displayName, username: val.name };
    }
    // Option object (for dropdowns)
    if (val.value !== undefined) return val.value;
    if (val.name !== undefined) return val.name;
    // Status/resolution objects
    if (val.name) return val.name;
    // Keep other objects as-is
    return val;
  }
  
  return val;
}

/** Transform raw Jira issue to clean JSON document */
function transformIssue(raw: JiraIssue): Record<string, any> {
  const f = raw.fields;
  const doc: Record<string, any> = {
    key: raw.key,
    url: `https://jira.hl7.org/browse/${raw.key}`,
  };
  
  // Standard fields with explicit mapping
  doc.summary = f.summary || null;
  doc.description = f.description || null;
  doc.status = extractValue(f.status);
  doc.resolution = extractValue(f.resolution);
  doc.priority = extractValue(f.priority);
  doc.issue_type = extractValue(f.issuetype);
  doc.created_at = f.created || null;
  doc.updated_at = f.updated || null;
  doc.resolved_at = f.resolutiondate || null;
  
  // People
  doc.reporter = extractValue(f.reporter);
  doc.assignee = extractValue(f.assignee);
  doc.creator = extractValue(f.creator);
  
  // Labels and components
  doc.labels = f.labels?.length > 0 ? f.labels : null;
  doc.components = f.components?.map((c: any) => c.name).filter(Boolean);
  if (doc.components?.length === 0) doc.components = null;
  
  // Attachments
  if (f.attachment?.length > 0) {
    doc.attachments = f.attachment.map((a: any) => ({
      filename: a.filename,
      size: a.size,
      url: a.content,
      created: a.created,
    }));
  }
  
  // Comments
  const comments = f.comment?.comments || [];
  if (comments.length > 0) {
    doc.comments = comments.map((c: any) => ({
      author: extractValue(c.author),
      body: c.body,
      created_at: c.created,
    }));
  }
  
  // Subtasks
  if (f.subtasks?.length > 0) {
    doc.subtasks = f.subtasks.map((s: any) => ({
      key: s.key,
      summary: s.fields?.summary,
      status: s.fields?.status?.name,
    }));
  }
  
  // Issue links (standard Jira field)
  if (f.issuelinks?.length > 0) {
    doc.issue_links = f.issuelinks.map((link: any) => {
      const target = link.outwardIssue || link.inwardIssue;
      const direction = link.outwardIssue ? "outward" : "inward";
      const relation = direction === "outward" ? link.type?.outward : link.type?.inward;
      return {
        relation,
        direction,
        target_key: target?.key,
        target_summary: target?.fields?.summary,
        target_status: target?.fields?.status?.name,
      };
    }).filter((l: any) => l.target_key);
    if (doc.issue_links.length === 0) doc.issue_links = undefined;
  }
  
  // Custom fields - map to semantic names
  for (const [jiraField, semanticName] of Object.entries(FIELD_MAP)) {
    const val = extractValue(f[jiraField]);
    if (val !== null && val !== undefined) {
      doc[semanticName] = val;
    }
  }
  
  return doc;
}

function createDatabase(dbPath: string): Database {
  const db = new Database(dbPath);
  
  db.exec("PRAGMA journal_mode = WAL");
  
  db.exec("DROP TABLE IF EXISTS issues_fts");
  db.exec("DROP TABLE IF EXISTS loader_state");
  db.exec("DROP TABLE IF EXISTS issues");

  // Simple schema: key + JSON document
  db.exec(`
    CREATE TABLE issues (
      key TEXT PRIMARY KEY,
      data JSON NOT NULL
    )
  `);

  createIssuesFtsTable(db);
  createStateTable(db);

  return db;
}

function createIssuesFtsTable(db: Database) {
  // FTS5 index on searchable text fields. This is contentless, so rowid is
  // the stable link back to issues.rowid; column values are not readable.
  db.exec(`
    CREATE VIRTUAL TABLE issues_fts USING fts5(
      key,
      summary,
      description,
      specification,
      work_group,
      related_artifacts,
      resolution_description,
      labels,
      comments_text,
      content='',
      contentless_delete=1
    )
  `);
}

function openDatabaseForResume(dbPath: string): Database {
  const db = new Database(dbPath);
  createStateTable(db);
  return db;
}

function createStateTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loader_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
}

function getState(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM loader_state WHERE key = ?").get(key) as any;
  return row?.value || null;
}

function setState(db: Database, key: string, value: string) {
  db.prepare(`
    INSERT INTO loader_state (key, value, updated_at)
    VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(key, value);
}

function getResumePoint(db: Database): number {
  const result = db.query("SELECT COUNT(*) as cnt FROM issues").get() as any;
  return result?.cnt || 0;
}

function getLastUpdatedTimestamp(db: Database): string | null {
  const stateValue = getState(db, STATE_JIRA_WATERMARK);
  if (stateValue) return stateValue;

  const result = db
    .query("SELECT MAX(json_extract(data, '$.updated_at')) as updated_at FROM issues")
    .get() as any;
  return result?.updated_at || null;
}

function formatJqlDate(value: string | Date, timeZone = "UTC"): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid updated_at timestamp: ${value}`);
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map(part => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function subtractHours(timestamp: string, hours: number): Date {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid updated_at timestamp: ${timestamp}`);
  }
  date.setTime(date.getTime() - hours * 60 * 60 * 1000);
  return date;
}

function nowIso(): string {
  return new Date().toISOString();
}

function printHelp(): void {
  console.log(`
FHIR Jira Issue Downloader

Usage:
  bun run jira/download.ts --cookie-file <path>
  bun run jira/download.ts --cookie "JSESSIONID=...; seraph.rememberme.cookie=..."
  bun run jira/download.ts

Options:
  --cookie <value>       Raw Cookie header value
  --cookie-file <path>   File containing raw cookies, a Cookie: header, or browser copy-as-cURL output.
                         Defaults to first existing file: ${DEFAULT_COOKIE_FILES.join(", ")}
  --output <file>        Output database path (default: jira/data.db)
  --resume               Resume an interrupted full download ordered by key
  --incremental          Fetch issues updated since the last successful run
  --since-last           Alias for --incremental
  --overlap-hours <n>    Re-fetch this much overlap for clock/pagination safety (default: ${DEFAULT_OVERLAP_HOURS})
  --jql-time-zone <tz>   Override Jira's authenticated user time zone for incremental JQL literals
  --help                 Show this help
`);
}

async function readDefaultCookieFile(): Promise<{ path: string; text: string } | null> {
  for (const path of DEFAULT_COOKIE_FILES) {
    if (existsSync(path)) {
      return { path, text: await Bun.file(path).text() };
    }
  }
  return null;
}

function insertIssue(db: Database, issue: JiraIssue) {
  const doc = transformIssue(issue);
  const json = JSON.stringify(doc);
  
  // Upsert without replacing the row, so SQLite rowids remain stable.
  db.prepare(`
    INSERT INTO issues (key, data) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET data = excluded.data
  `)
    .run(doc.key, json);

  const row = db.query("SELECT rowid FROM issues WHERE key = ?").get(doc.key) as any;
  upsertIssueFts(db, row.rowid, doc);
}

function upsertIssueFts(db: Database, rowid: number, doc: Record<string, any>) {
  // Build FTS content
  const commentsText = doc.comments?.map((c: any) => c.body).join("\n") || "";
  const labelsText = Array.isArray(doc.labels) ? doc.labels.join(" ") : (doc.labels || "");
  const artifactsText = Array.isArray(doc.related_artifacts) ? doc.related_artifacts.join(" ") : (doc.related_artifacts || "");
  const specText = Array.isArray(doc.specification) ? doc.specification.join(" ") : (doc.specification || "");
  const wgText = Array.isArray(doc.work_group) ? doc.work_group.join(" ") : (doc.work_group || "");
  
  // Delete old FTS entry if exists, then insert new at the same rowid as issues.
  db.prepare(`DELETE FROM issues_fts WHERE rowid = ?`).run(rowid);
  db.prepare(`
    INSERT INTO issues_fts (rowid, key, summary, description, specification, work_group,
                            related_artifacts, resolution_description, labels, comments_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rowid,
    doc.key,
    doc.summary || "",
    doc.description || "",
    specText,
    wgText,
    artifactsText,
    doc.resolution_description || "",
    labelsText,
    commentsText
  );
}

function rebuildIssueFts(db: Database) {
  console.log("Rebuilding Jira FTS index...");
  db.exec("DROP TABLE IF EXISTS issues_fts");
  createIssuesFtsTable(db);

  const rows = db.query("SELECT rowid, data FROM issues").all() as any[];
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      upsertIssueFts(db, row.rowid, JSON.parse(row.data));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function ensureIssueFtsSynced(db: Database) {
  const issueCount = db.query("SELECT COUNT(*) as cnt FROM issues").get() as any;
  const ftsCount = db.query("SELECT COUNT(*) as cnt FROM issues_fts").get() as any;
  const orphanCount = db.query(`
    SELECT COUNT(*) as cnt
    FROM issues_fts f
    LEFT JOIN issues i ON i.rowid = f.rowid
    WHERE i.rowid IS NULL
  `).get() as any;

  if (issueCount.cnt !== ftsCount.cnt || orphanCount.cnt !== 0) {
    rebuildIssueFts(db);
  }
}

function createIndexes(db: Database) {
  console.log("Creating indexes...");
  // JSON indexes for common queries
  db.exec(`CREATE INDEX IF NOT EXISTS idx_status ON issues(json_extract(data, '$.status'))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_resolution ON issues(json_extract(data, '$.resolution'))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_created ON issues(json_extract(data, '$.created_at'))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_updated ON issues(json_extract(data, '$.updated_at'))`);
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      cookie: { type: "string" },
      "cookie-file": { type: "string" },
      output: { type: "string", default: new URL("./data.db", import.meta.url).pathname },
      resume: { type: "boolean", default: false },
      "since-last": { type: "boolean", default: false },
      incremental: { type: "boolean", default: false },
      "changes-since-last-db-generation": { type: "boolean", default: false },
      "overlap-hours": { type: "string", default: String(DEFAULT_OVERLAP_HOURS) },
      "jql-time-zone": { type: "string" },
      jql: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  let cookies: string;
  
  if (values["cookie-file"]) {
    cookies = await Bun.file(values["cookie-file"]).text();
  } else if (values.cookie) {
    cookies = values.cookie;
  } else {
    const defaultCookie = await readDefaultCookieFile();
    if (defaultCookie) {
      console.log(`Using cookie file: ${defaultCookie.path}`);
      cookies = defaultCookie.text;
    } else {
      console.error("Usage: bun run jira/download.ts --cookie 'JSESSIONID=...'");
      console.error("   or: bun run jira/download.ts --cookie-file jira-cookie.txt");
      console.error(`   or create one of: ${DEFAULT_COOKIE_FILES.join(", ")}`);
      console.error("   Add --resume to continue an interrupted download");
      console.error("   Add --incremental to fetch updates since the last successful run");
      process.exit(1);
    }
  }

  cookies = parseCookies(cookies);
  const sinceLast =
    (values["since-last"] as boolean) ||
    (values.incremental as boolean) ||
    (values["changes-since-last-db-generation"] as boolean);
  const resume = values.resume as boolean;
  const dbPath = values.output as string;
  const overlapHours = Number.parseFloat(values["overlap-hours"] as string);

  if (!Number.isFinite(overlapHours) || overlapHours < 0) {
    console.error("--overlap-hours must be a non-negative number.");
    process.exit(1);
  }

  if (sinceLast && resume) {
    console.error("Choose one of --resume or --since-last, not both.");
    process.exit(1);
  }

  let jql = (values.jql as string) || "project=FHIR ORDER BY key ASC";
  const incrementalRunStartedAt = nowIso();

  if (sinceLast) {
    if (!existsSync(dbPath)) {
      console.error(`No existing database found at ${dbPath}.`);
      console.error("Run without --since-last to create a fresh database.");
      process.exit(1);
    }
    const existingDb = openDatabaseForResume(dbPath);
    const lastUpdated = getLastUpdatedTimestamp(existingDb);
    existingDb.close();
    if (!lastUpdated) {
      console.error("No updated_at timestamps found in the existing database.");
      console.error("Run without --since-last to create a fresh database.");
      process.exit(1);
    }
    const sinceDate = subtractHours(lastUpdated, overlapHours);
    const jqlTimeZone = (values["jql-time-zone"] as string) || await fetchJiraUserTimeZone(cookies);
    const since = formatJqlDate(sinceDate, jqlTimeZone);
    const until = formatJqlDate(incrementalRunStartedAt, jqlTimeZone);
    jql = `project=FHIR AND updated >= "${since}" AND updated < "${until}" ORDER BY updated ASC, key ASC`;
    console.log(`Incremental mode: updated >= "${since}" and < "${until}" (${jqlTimeZone}, includes ${overlapHours}h overlap)`);
  }

  console.log("Testing connection...");
  const testResponse = await fetchBatch(0, cookies, jql, 1);
  const total = testResponse.total;
  console.log(`Total issues available: ${total}`);

  let db: Database;
  let startAt = 0;

  if (resume && existsSync(dbPath)) {
    console.log(`Resuming download from existing database: ${dbPath}`);
    db = openDatabaseForResume(dbPath);
    startAt = getResumePoint(db);
    console.log(`Already have ${startAt} issues, resuming from there...`);
  } else if (sinceLast || values.jql) {
    console.log(`Opening existing database for updates: ${dbPath}`);
    db = openDatabaseForResume(dbPath);
  } else {
    console.log(`Creating fresh database: ${dbPath}`);
    db = createDatabase(dbPath);
  }

  const batchSize = 100;

  console.log("Downloading issues...");
  
  while (startAt < total) {
    let inTransaction = false;
    try {
      const response = await fetchBatch(startAt, cookies, jql, batchSize);
      
      db.exec("BEGIN");
      inTransaction = true;
      for (const issue of response.issues) {
        insertIssue(db, await hydratePagedComments(issue, cookies));
      }
      db.exec("COMMIT");
      inTransaction = false;

      startAt += response.issues.length;
      const pct = ((startAt / total) * 100).toFixed(1);
      process.stdout.write(`\r  ${startAt}/${total} (${pct}%)`);

      await Bun.sleep(150);
    } catch (error: any) {
      console.error(`\nError at ${startAt}:`, error.message);
      if (inTransaction) db.exec("ROLLBACK");
      
      if (error.message.includes("403") || error.message.includes("401")) {
        console.error("\n❌ Session expired! Save your progress and get fresh cookies.");
        console.error(`   Current progress: ${startAt}/${total} issues`);
        console.error(`   Resume with: bun run jira/download.ts --cookie-file cookies.txt --resume`);
        break;
      }
      
      await Bun.sleep(2000);
    }
  }

  ensureIssueFtsSynced(db);
  createIndexes(db);
  if (sinceLast && startAt >= total) {
    setState(db, STATE_JIRA_WATERMARK, incrementalRunStartedAt);
    setState(db, STATE_JIRA_LAST_RUN, incrementalRunStartedAt);
  }

  // Print stats
  const issueCount = db.query("SELECT COUNT(*) as cnt FROM issues").get() as any;

  console.log("\n\n✅ Done!");
  if (sinceLast) {
    console.log(`   Updated issues: ${startAt}/${total}`);
    console.log(`   Database issues: ${issueCount.cnt}`);
  } else {
    console.log(`   Issues: ${issueCount.cnt}/${total}`);
  }
  console.log(`   Database: ${dbPath}`);

  if (!sinceLast && issueCount.cnt < total) {
    console.log(`\n⚠️  Download incomplete! Missing ${total - issueCount.cnt} issues.`);
    console.log(`   Get fresh cookies and run with --resume to continue.`);
  }

  if (sinceLast && startAt < total) {
    console.log(`\n⚠️  Incremental update incomplete! Missing ${total - startAt} issues.`);
    console.log(`   Get fresh cookies and rerun with --since-last.`);
  }

  db.close();
}

main().catch(console.error);
