/**
 * FHIR Chat (chat.fhir.org) Message Downloader
 * 
 * Downloads messages from the FHIR Zulip chat into a local SQLite database.
 * 
 * Authentication options:
 *   --email/--api-key    Use Zulip API credentials
 *   --cred-file          Path to zuliprc-style credentials file
 *   --browser            Use browser scraping (slower, for public streams only)
 * 
 * Usage:
 *   bun run src/download.ts --email user@example.com --api-key xxx
 *   bun run src/download.ts --cred-file ~/.zuliprc
 *   bun run src/download.ts --browser  # Scrape public streams only
 */

import { Database } from "bun:sqlite";
import { parseArgs } from "util";
import { existsSync, readFileSync } from "fs";

const BASE_URL = "https://chat.fhir.org";
const API_URL = `${BASE_URL}/api/v1`;
const STATE_LAST_MESSAGE_ID = "zulip.last_message_id";
const STATE_EVENT_QUEUE_ID = "zulip.event_queue_id";
const STATE_LAST_EVENT_ID = "zulip.last_event_id";
const STATE_LAST_SUCCESSFUL_RUN = "zulip.last_successful_run_at";
export const DEFAULT_EXCLUDED_STREAM_NAMES = [
  "committers/notification",
  "tooling/Package Crawlers",
  "test.fhir.org/internal",
  "tx.fhir.org/notification",
  "fhircast-github",
  "cds hooks/github",
];

interface Credentials {
  email: string;
  apiKey: string;
}

interface ZulipStream {
  stream_id: number;
  name: string;
  description: string;
  is_web_public: boolean;
  message_retention_days: number | null;
}

interface ZulipMessage {
  id: number;
  sender_id: number;
  sender_full_name: string;
  sender_email: string;
  content: string;
  subject: string;  // topic
  timestamp: number;
  stream_id: number;
  display_recipient: string;  // stream name
  reactions: Array<{ emoji_name: string; user_id: number }>;
  last_edit_timestamp?: number;
  last_moved_timestamp?: number;
}

function parseCredFile(path: string): Credentials {
  const content = readFileSync(path, "utf-8");
  let email = "";
  let apiKey = "";
  
  for (const line of content.split("\n")) {
    const [key, val] = line.split("=").map(s => s.trim());
    if (key === "email") email = val;
    if (key === "key") apiKey = val;
  }
  
  if (!email || !apiKey) {
    throw new Error("Credentials file must contain email= and key= lines");
  }
  
  return { email, apiKey };
}

async function apiRequest(
  endpoint: string,
  creds: Credentials,
  params?: Record<string, string>,
  method: "GET" | "POST" = "GET"
): Promise<any> {
  const url = new URL(`${API_URL}${endpoint}`);
  if (method === "GET" && params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }
  
  const auth = Buffer.from(`${creds.email}:${creds.apiKey}`).toString("base64");
  const headers: Record<string, string> = {
    "Authorization": `Basic ${auth}`,
    "Accept": "application/json",
  };

  let body: string | undefined;
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(params || {}).toString();
  }
  
  const response = await fetch(url.toString(), {
    method,
    headers: {
      ...headers,
    },
    body,
  });
  
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`API error ${response.status}: ${text.slice(0, 200)}`);
  }
  
  return response.json();
}

async function getStreams(creds: Credentials): Promise<ZulipStream[]> {
  const result = await apiRequest("/streams", creds, { include_web_public: "true" });
  return result.streams;
}

async function getMessagesForNarrow(
  creds: Credentials,
  narrow: string,
  anchor: string | number = "oldest",
  numAfter = 1000,
  includeAnchor = true
): Promise<{ messages: ZulipMessage[]; found_newest: boolean }> {
  const result = await apiRequest("/messages", creds, {
    anchor: String(anchor),
    include_anchor: includeAnchor ? "true" : "false",
    num_before: "0",
    num_after: String(numAfter),
    narrow,
    allow_empty_topic_name: "true",
  });
  return { messages: result.messages, found_newest: result.found_newest };
}

async function getPublicMessages(
  creds: Credentials,
  anchor: string | number,
  numAfter = 1000,
  includeAnchor = false
): Promise<{ messages: ZulipMessage[]; found_newest: boolean }> {
  return getMessagesForNarrow(
    creds,
    JSON.stringify([{ operator: "channels", operand: "public" }]),
    anchor,
    numAfter,
    includeAnchor
  );
}

async function getMessagesByIds(creds: Credentials, messageIds: number[]): Promise<ZulipMessage[]> {
  if (messageIds.length === 0) return [];
  const result = await apiRequest("/messages", creds, {
    message_ids: JSON.stringify(messageIds),
    allow_empty_topic_name: "true",
  });
  return result.messages || [];
}

function createDatabase(dbPath: string, reset=true): Database {
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  
  db.exec("PRAGMA busy_timeout=15000");
  if(!reset && db.query("select 1 from sqlite_master where name='messages'").get())return db;
  // Reset only this source
  db.exec("DROP TABLE IF EXISTS messages_fts");

  db.exec("DROP TABLE IF EXISTS messages");
  db.exec("DROP TABLE IF EXISTS streams");
  
  db.exec(`
    CREATE TABLE streams (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      is_web_public INTEGER DEFAULT 0,
      message_count INTEGER DEFAULT 0
    )
  `);
  
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY,
      stream_id INTEGER NOT NULL,
      stream_name TEXT NOT NULL,
      topic TEXT NOT NULL,
      sender_id INTEGER,
      sender_name TEXT,
      sender_email TEXT,
      content TEXT,
      timestamp INTEGER,
      created_at TEXT,
      reactions TEXT,
      last_edit_timestamp INTEGER,
      last_moved_timestamp INTEGER,
      FOREIGN KEY (stream_id) REFERENCES streams(id)
    )
  `);
  
  db.exec(`
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      stream_name,
      topic,
      sender_name,
      content,
      content='messages',
      content_rowid='id'
    )
  `);

  createStateTable(db);
  db.run("delete from loader_state where key like 'zulip.%'");
  createFtsTriggers(db);
  
  return db;
}

function openDatabaseForResume(dbPath: string): Database {
  const db = new Database(dbPath);
  migrateDatabase(db);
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

function columnExists(db: Database, table: string, column: string): boolean {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as any[];
  return columns.some(c => c.name === column);
}

function migrateDatabase(db: Database) {
  db.exec("PRAGMA journal_mode = WAL");
  createStateTable(db);
  if (!columnExists(db, "messages", "last_edit_timestamp")) {
    db.exec("ALTER TABLE messages ADD COLUMN last_edit_timestamp INTEGER");
  }
  if (!columnExists(db, "messages", "last_moved_timestamp")) {
    db.exec("ALTER TABLE messages ADD COLUMN last_moved_timestamp INTEGER");
  }
  createFtsTriggers(db);
}

function createFtsTriggers(db: Database) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, stream_name, topic, sender_name, content)
      VALUES (new.id, new.stream_name, new.topic, new.sender_name, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, stream_name, topic, sender_name, content)
      VALUES('delete', old.id, old.stream_name, old.topic, old.sender_name, old.content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, stream_name, topic, sender_name, content)
      VALUES('delete', old.id, old.stream_name, old.topic, old.sender_name, old.content);
      INSERT INTO messages_fts(rowid, stream_name, topic, sender_name, content)
      VALUES (new.id, new.stream_name, new.topic, new.sender_name, new.content);
    END;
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

function getLastGlobalMessageId(db: Database): number | null {
  const stateValue = getState(db, STATE_LAST_MESSAGE_ID);
  if (stateValue) {
    const parsed = Number.parseInt(stateValue, 10);
    if (Number.isFinite(parsed)) return parsed;
  }

  const row = db.query("SELECT MAX(id) as max_id FROM messages").get() as any;
  return row?.max_id || null;
}

function insertStream(db: Database, stream: ZulipStream) {
  db.prepare(`
    INSERT INTO streams (id, name, description, is_web_public)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      is_web_public = excluded.is_web_public
  `).run(stream.stream_id, stream.name, stream.description, stream.is_web_public ? 1 : 0);
}

function insertMessages(db: Database, messages: ZulipMessage[]) {
  const insert = db.prepare(`
    INSERT INTO messages
    (id, stream_id, stream_name, topic, sender_id, sender_name, sender_email, content,
     timestamp, created_at, reactions, last_edit_timestamp, last_moved_timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      stream_id = excluded.stream_id,
      stream_name = excluded.stream_name,
      topic = excluded.topic,
      sender_id = excluded.sender_id,
      sender_name = excluded.sender_name,
      sender_email = excluded.sender_email,
      content = excluded.content,
      timestamp = excluded.timestamp,
      created_at = excluded.created_at,
      reactions = excluded.reactions,
      last_edit_timestamp = excluded.last_edit_timestamp,
      last_moved_timestamp = excluded.last_moved_timestamp
  `);
  
  for (const msg of messages) {
    const createdAt = new Date(msg.timestamp * 1000).toISOString();
    const reactions = msg.reactions?.length ? JSON.stringify(msg.reactions) : null;
    const streamName = typeof msg.display_recipient === "string" ? msg.display_recipient : "";
    
    insert.run(
      msg.id,
      msg.stream_id,
      streamName,
      msg.subject,
      msg.sender_id,
      msg.sender_full_name,
      msg.sender_email,
      msg.content,
      msg.timestamp,
      createdAt,
      reactions,
      msg.last_edit_timestamp || null,
      msg.last_moved_timestamp || null
    );
  }
}

function deleteMessages(db: Database, messageIds: number[]) {
  if (messageIds.length === 0) return;
  const del = db.prepare("DELETE FROM messages WHERE id = ?");
  for (const id of messageIds) {
    del.run(id);
  }
}

function pruneExcludedStreams(db: Database, excludedStreamNames: Set<string>) {
  if (excludedStreamNames.size === 0) return;
  const names = [...excludedStreamNames];
  const placeholders = names.map(() => "?").join(", ");
  const count = db
    .query(`SELECT COUNT(*) as cnt FROM messages WHERE stream_name IN (${placeholders})`)
    .get(...names) as any;

  if (!count?.cnt) {
    db.prepare(`DELETE FROM streams WHERE name IN (${placeholders})`).run(...names);
    return;
  }

  console.log(`Pruning ${count.cnt.toLocaleString()} message(s) from excluded noisy streams...`);
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM messages WHERE stream_name IN (${placeholders})`).run(...names);
    db.prepare(`DELETE FROM streams WHERE name IN (${placeholders})`).run(...names);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function createIndexes(db: Database) {
  console.log("Creating indexes...");
  db.exec("CREATE INDEX IF NOT EXISTS idx_stream ON messages(stream_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_topic ON messages(topic)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_sender ON messages(sender_name)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_stream_topic ON messages(stream_id, topic)");
}

function updateStreamCounts(db: Database) {
  db.exec(`
    UPDATE streams SET message_count = (
      SELECT COUNT(*) FROM messages WHERE messages.stream_id = streams.id
    )
  `);
}

function indexedMessages(messages: ZulipMessage[], publicStreamIds: Set<number>): ZulipMessage[] {
  return messages.filter(msg => publicStreamIds.has(msg.stream_id));
}

function ensureFtsSynced(db: Database) {
  const msgCount = db.query("SELECT COUNT(*) as cnt FROM messages").get() as any;
  const ftsCount = db.query("SELECT COUNT(*) as cnt FROM messages_fts").get() as any;
  if (msgCount.cnt !== ftsCount.cnt) {
    console.log(`Rebuilding FTS index (${ftsCount.cnt} indexed rows for ${msgCount.cnt} messages)...`);
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  }
}

async function registerEventQueue(creds: Credentials, db: Database) {
  const result = await apiRequest("/register", creds, {
    event_types: JSON.stringify(["message", "update_message", "delete_message", "reaction", "stream"]),
    fetch_event_types: JSON.stringify([]),
    all_public_streams: "true",
    apply_markdown: "true",
    client_capabilities: JSON.stringify({
      bulk_message_deletion: true,
      empty_topic_name: true,
      notification_settings_null: true,
    }),
    idle_queue_timeout: String(7 * 24 * 60 * 60),
  }, "POST");

  if (result.queue_id) {
    setState(db, STATE_EVENT_QUEUE_ID, result.queue_id);
    setState(db, STATE_LAST_EVENT_ID, String(result.last_event_id ?? -1));
    console.log("Registered Zulip event queue for edit/delete tracking.");
  }
}

async function ensureEventQueue(creds: Credentials, db: Database) {
  if (!getState(db, STATE_EVENT_QUEUE_ID) || getState(db, STATE_LAST_EVENT_ID) === null) {
    await registerEventQueue(creds, db);
  }
}

async function applyQueuedEvents(creds: Credentials, db: Database, publicStreamIds: Set<number>) {
  const queueId = getState(db, STATE_EVENT_QUEUE_ID);
  let lastEventId = getState(db, STATE_LAST_EVENT_ID);

  if (!queueId || lastEventId === null) {
    await registerEventQueue(creds, db);
    return;
  }

  let applied = 0;

  while (true) {
    let result: any;
    try {
      result = await apiRequest("/events", creds, {
        queue_id: queueId,
        last_event_id: lastEventId,
        dont_block: "true",
      });
    } catch (error: any) {
      console.warn(`Could not continue Zulip event queue (${error.message}); registering a new queue.`);
      await registerEventQueue(creds, db);
      return;
    }

    const events = result.events || [];
    if (events.length === 0) break;

    const directMessages: ZulipMessage[] = [];
    const refreshIds = new Set<number>();
    const deleteIds = new Set<number>();

    for (const event of events) {
      if (event.type === "message" && event.message) {
        directMessages.push(event.message);
      } else if (event.type === "delete_message") {
        for (const id of event.message_ids || []) deleteIds.add(id);
      } else if (event.type === "update_message") {
        if (event.message_id) refreshIds.add(event.message_id);
        for (const id of event.message_ids || []) refreshIds.add(id);
      } else if (event.type === "reaction" && event.message_id) {
        refreshIds.add(event.message_id);
      }
      lastEventId = String(event.id);
    }

    const refreshedMessages = await getMessagesByIds(creds, [...refreshIds]);
    const refreshedIds = new Set(refreshedMessages.map(msg => msg.id));
    for (const id of refreshIds) {
      if (!refreshedIds.has(id)) deleteIds.add(id);
    }

    const upserts = [
      ...indexedMessages(directMessages, publicStreamIds),
      ...indexedMessages(refreshedMessages, publicStreamIds),
    ];
    for (const msg of refreshedMessages) {
      if (!publicStreamIds.has(msg.stream_id)) deleteIds.add(msg.id);
    }

    db.exec("BEGIN");
    try {
      insertMessages(db, upserts);
      deleteMessages(db, [...deleteIds]);
      setState(db, STATE_LAST_EVENT_ID, lastEventId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    applied += events.length;
  }

  if (applied > 0) {
    console.log(`Applied ${applied} queued Zulip event(s).`);
  }
}

async function downloadWithApi(creds: Credentials, dbPath: string, appendMode: boolean, includeNoisyStreams: boolean) {
  console.log("Testing connection...");
  const allStreams = await getStreams(creds);
  console.log(`Found ${allStreams.length} total streams`);
  
  // Filter to web-public streams, omitting high-volume machine-generated noise by default.
  const excludedStreamNames = includeNoisyStreams ? new Set<string>() : new Set(DEFAULT_EXCLUDED_STREAM_NAMES);
  const publicStreams = allStreams.filter(s => s.is_web_public);
  const streams = publicStreams.filter(s => !excludedStreamNames.has(s.name));
  const publicStreamIds = new Set(streams.map(s => s.stream_id));
  console.log(
    `Filtering to ${streams.length} indexed public streams ` +
    `(skipping ${allStreams.length - publicStreams.length} private and ${publicStreams.length - streams.length} noisy)`
  );
  
  let db: Database;
  if (appendMode && existsSync(dbPath)) {
    console.log(`Opening existing database for incremental update: ${dbPath}`);
    db = openDatabaseForResume(dbPath);
  } else {
    console.log(`Creating fresh database: ${dbPath}`);
    db = createDatabase(dbPath);
  }
  
  // Insert streams
  for (const stream of streams) {
    insertStream(db, stream);
  }
  pruneExcludedStreams(db, excludedStreamNames);
  
  let totalMessages = 0;
  
  if (appendMode && existsSync(dbPath)) {
    await applyQueuedEvents(creds, db, publicStreamIds);
  }
  await ensureEventQueue(creds, db);

  // Download messages globally across public channels, then keep only web-public streams.
  console.log("\n" + "=".repeat(60));
  console.log(appendMode ? "Starting incremental Zulip message sync..." : "Starting fresh Zulip message download...");
  console.log("=".repeat(60) + "\n");

  const startTime = Date.now();
  let anchor: string | number = "oldest";
  let includeAnchor = true;
  if (appendMode) {
    const lastId = getLastGlobalMessageId(db);
    if (lastId) {
      anchor = lastId;
      includeAnchor = false;
      console.log(`Resuming from global message cursor ${lastId}`);
    }
  }

  let foundNewest = false;
  let batchCount = 0;

  while (!foundNewest) {
    let inTransaction = false;
    try {
      const result = await getPublicMessages(creds, anchor, 1000, includeAnchor);
      includeAnchor = false;
      batchCount++;

      if (result.messages.length === 0) {
        break;
      }

      const indexed = indexedMessages(result.messages, publicStreamIds);
      const lastMessageId = result.messages[result.messages.length - 1].id;

      db.exec("BEGIN");
      inTransaction = true;
      insertMessages(db, indexed);
      setState(db, STATE_LAST_MESSAGE_ID, String(lastMessageId));
      db.exec("COMMIT");
      inTransaction = false;

      totalMessages += indexed.length;
      anchor = lastMessageId;
      foundNewest = result.found_newest;

      process.stdout.write(`\r        ${totalMessages.toLocaleString()} indexed messages (batch ${batchCount}, cursor ${anchor})...`);

      await Bun.sleep(100);
    } catch (error: any) {
      console.error(`\n        Error: ${error.message}`);
      if (inTransaction) db.exec("ROLLBACK");
      break;
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\r        ✓ ${totalMessages.toLocaleString()} indexed messages in ${elapsed}s`);
  
  console.log("\n" + "=".repeat(60));
  
  ensureFtsSynced(db);
  createIndexes(db);
  updateStreamCounts(db);
  setState(db, STATE_LAST_SUCCESSFUL_RUN, new Date().toISOString());
  await ensureEventQueue(creds, db);
  
  // Print stats
  const msgCount = db.query("SELECT COUNT(*) as cnt FROM messages").get() as any;
  const streamCount = db.query("SELECT COUNT(*) as cnt FROM streams").get() as any;
  
  console.log("\n✅ Done!");
  console.log(`   Streams: ${streamCount.cnt}`);
  console.log(`   Messages: ${msgCount.cnt}`);
  console.log(`   Database: ${dbPath}`);
  
  db.close();
}

// Browser-based scraping for public streams (when no API credentials)
async function downloadWithBrowser(dbPath: string) {
  console.log("Browser scraping not yet implemented.");
  console.log("Please provide API credentials with --email and --api-key");
  console.log("\nTo get API credentials:");
  console.log("1. Log in to https://chat.fhir.org");
  console.log("2. Go to Settings > Personal Settings > Account & Privacy");
  console.log("3. Click 'Show/change your API key'");
  process.exit(1);
}

async function main() {
  const args = Bun.argv.slice(2);
  
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
FHIR Chat Downloader

Downloads messages from chat.fhir.org into a local SQLite database.

Usage:
  bun run src/download.ts --email <email> --api-key <key>
  bun run src/download.ts --cred-file <path>

Options:
  --email <email>      Your chat.fhir.org email
  --api-key <key>      Your Zulip API key
  --cred-file <path>   Path to zuliprc-style credentials file
  --output <file>      Output database path (default: exports/community.db)
  --resume             Resume interrupted download / append new messages
  --incremental        Append new messages and apply queued edit/delete events
  --include-noisy-streams
                       Include bot-heavy notification/crawler streams
  --help               Show this help

To get API credentials:
  1. Log in to https://chat.fhir.org
  2. Go to Settings > Personal Settings > Account & Privacy
  3. Click 'Show/change your API key'
`);
    return;
  }
  
  const { values } = parseArgs({
    args,
    options: {
      email: { type: "string" },
      "api-key": { type: "string" },
      "cred-file": { type: "string" },
      output: { type: "string", default: process.env.COMMUNITY_DB || new URL("../exports/community.db", import.meta.url).pathname },
      resume: { type: "boolean", default: false },
      incremental: { type: "boolean", default: false },
      "include-noisy-streams": { type: "boolean", default: false },
      browser: { type: "boolean", default: false },
    },
  });
  
  const dbPath = values.output as string;
  const appendMode = (values.resume as boolean) || (values.incremental as boolean);
  const includeNoisyStreams = values["include-noisy-streams"] as boolean;
  
  // Determine credentials
  let creds: Credentials | null = null;
  
  if (values["cred-file"]) {
    creds = parseCredFile(values["cred-file"] as string);
  } else if (values.email && values["api-key"]) {
    creds = { email: values.email as string, apiKey: values["api-key"] as string };
  }
  
  if (creds) {
    await downloadWithApi(creds, dbPath, appendMode, includeNoisyStreams);
  } else if (values.browser) {
    await downloadWithBrowser(dbPath);
  } else {
    console.error("Usage:");
    console.error("  bun run src/download.ts --email <email> --api-key <key>");
    console.error("  bun run src/download.ts --cred-file <path>");
    console.error("  bun run src/download.ts --browser  (for public streams only)");
    console.error("\nOptions:");
    console.error("  --output <file>   Output database path (default: exports/community.db)");
    console.error("  --resume          Resume interrupted download / append new messages");
    console.error("  --incremental     Append new messages and apply queued edit/delete events");
    console.error("  --include-noisy-streams");
    console.error("                    Include bot-heavy notification/crawler streams");
    process.exit(1);
  }
}

if (import.meta.main) main().catch(console.error);

export { createDatabase, createIndexes };
