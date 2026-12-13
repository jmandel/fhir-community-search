import { Database } from "bun:sqlite";
import { ensureDatabase } from "../confluence/download";
import { RawStore } from "../confluence/raw";
import { createDatabase as zulip, createIndexes } from "../zulip/download";

export const collectionPath =
  process.env.COMMUNITY_DB ||
  new URL("../exports/community.db", import.meta.url).pathname;

export function initialize(path = collectionPath) {
  process.umask(0o077);
  const db = ensureDatabase(path);
  new RawStore(db);
  db.exec(`
 CREATE TABLE IF NOT EXISTS issues(key TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS raw(id INTEGER PRIMARY KEY,kind TEXT,key TEXT,url TEXT,fetched_at TEXT,body BLOB);
 CREATE INDEX IF NOT EXISTS raw_kind_key ON raw(kind,key);
 CREATE TABLE IF NOT EXISTS restricted(key TEXT PRIMARY KEY,project TEXT);
 CREATE TABLE IF NOT EXISTS field_index(field TEXT PRIMARY KEY,name TEXT,issues INTEGER);
 CREATE TABLE IF NOT EXISTS filters(id TEXT PRIMARY KEY,name TEXT,owner TEXT,jql TEXT);
 CREATE TABLE IF NOT EXISTS projects(project TEXT PRIMARY KEY,issues INTEGER,with_changelog INTEGER,restricted INTEGER,transition_samples INTEGER,exported_from TEXT,exported_to TEXT,source TEXT);
 CREATE TABLE IF NOT EXISTS revisions(page INTEGER,version INTEGER,status INTEGER,data BLOB,PRIMARY KEY(page,version)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS expanded(page INTEGER PRIMARY KEY,version INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS filter_dependencies(id TEXT PRIMARY KEY,status INTEGER NOT NULL,shared INTEGER,jql TEXT);
 CREATE TABLE IF NOT EXISTS attachment_blobs(sha256 TEXT PRIMARY KEY, data BLOB NOT NULL,codec TEXT NOT NULL CHECK(codec IN ('identity','zstd'))) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS file_transfers(id INTEGER PRIMARY KEY,key TEXT NOT NULL,status,sha256 TEXT,folder TEXT);
 CREATE INDEX IF NOT EXISTS file_key ON file_transfers(key);
 `);
  db.close();
  const z = zulip(path, false);
  createIndexes(z);
  z.close();
}
if (import.meta.main) initialize();
