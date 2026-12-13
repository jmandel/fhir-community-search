-- Public search schema from confluence-latest (2026-06-08). No collection tables.
CREATE TABLE pages (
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
CREATE TABLE page_refs (
      page_id INTEGER NOT NULL,
      ref_type TEXT NOT NULL,
      ref_value TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      context TEXT,
      PRIMARY KEY (page_id, ref_type, ref_value, url),
      FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
    );
CREATE TABLE spaces (
      space_key TEXT PRIMARY KEY,
      name TEXT,
      tier TEXT,
      default_included INTEGER NOT NULL DEFAULT 0,
      watermark_date TEXT,
      last_manifest_sync_at TEXT,
      last_successful_sync_at TEXT,
      last_full_scan_at TEXT,
      page_count INTEGER
    );
CREATE TABLE loader_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
CREATE TABLE sync_runs (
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
CREATE INDEX idx_pages_space_kind ON pages(space_key, page_kind);
CREATE INDEX idx_pages_version_when ON pages(version_when);
CREATE INDEX idx_page_refs_value ON page_refs(ref_type, ref_value);
CREATE VIRTUAL TABLE pages_fts USING fts5(
      space_key,
      title,
      page_kind,
      labels_text,
      ancestors_text,
      plain_text,
      content='pages',
      content_rowid='id'
    );
CREATE TRIGGER pages_ai AFTER INSERT ON pages BEGIN
      INSERT INTO pages_fts(rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES (new.id, new.space_key, new.title, new.page_kind, new.labels_text, new.ancestors_text, new.plain_text);
    END;
CREATE TRIGGER pages_ad AFTER DELETE ON pages BEGIN
      INSERT INTO pages_fts(pages_fts, rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES('delete', old.id, old.space_key, old.title, old.page_kind, old.labels_text, old.ancestors_text, old.plain_text);
    END;
CREATE TRIGGER pages_au AFTER UPDATE ON pages BEGIN
      INSERT INTO pages_fts(pages_fts, rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES('delete', old.id, old.space_key, old.title, old.page_kind, old.labels_text, old.ancestors_text, old.plain_text);
      INSERT INTO pages_fts(rowid, space_key, title, page_kind, labels_text, ancestors_text, plain_text)
      VALUES (new.id, new.space_key, new.title, new.page_kind, new.labels_text, new.ancestors_text, new.plain_text);
    END;
