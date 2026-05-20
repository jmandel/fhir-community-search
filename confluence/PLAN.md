# Confluence Minutes Scraper - Plan

A concrete design for adding a third local data source, alongside `jira/` and `zulip/`, that mirrors HL7 Confluence pages into a searchable SQLite database.

The goal is to capture the meeting/minutes layer that often records what was actually discussed, then make it searchable and linkable to Jira issues, Zulip threads, GitHub changes, and FHIR spec/package references.

---

## 1. Current Findings

### Access

- Base URL: `https://confluence.hl7.org`.
- The site exposes Atlassian Server/Data Center style REST endpoints under `/rest/api/`.
- Anonymous access returns many public pages, but the scraper should **require authenticated cookies by default**. If the cookie is missing or `/rest/api/user/current` resolves to `Anonymous`, the sync must fail unless `--anonymous` is explicitly passed.
- Default cookie file: `confluence-cookie.txt`. The parser should accept raw `Cookie:` headers, browser "Copy as cURL" snippets using `-b`/`--cookie`, and `-H 'Cookie: ...'` forms.
- The cookie parser accepts the same input formats as the Jira loader, but `jira-cookie.txt` should not be a Confluence default. Operators can pass any file explicitly with `--cookie-file` if they know it contains valid Confluence cookies.

### API Behavior

- Metadata enumeration works well through CQL:
  - `GET /rest/api/content/search?cql=space=FHIRI AND type=page&limit=200&start=0&expand=version,space,metadata.labels`
  - Pagination uses `start` and `limit`.
  - `limit=200` works for metadata-only search.
- All-page full crawls can use CQL with `expand=body.storage,version,ancestors,space,metadata.labels` in 50-page batches. Confluence Data Center hard-caps CQL body expansions at 50 results, but this is still much faster than one body request per page.
- Incremental CQL should use lowercase `lastmodified` and Confluence's supported `yyyy-MM-dd HH:mm` timestamp literal:
  - `space=FHIRI AND type=page AND lastmodified >= "2026-05-01 00:00" AND lastmodified < "2026-05-20 09:54"`
  - The loader should still use an overlap window rather than exact `>` semantics because CQL filters at minute precision and because edits near a previous run boundary should be harmlessly rechecked.
- Full body fetch should be a separate per-page call:
  - `GET /rest/api/content/<id>?expand=body.storage,version,ancestors,space,metadata.labels`
- `body.storage` is the primary canonical source. It is Confluence storage XML/HTML, preserves macros, and was more reliable in probing.
- `body.export_view` is useful rendered HTML but can be expensive/intermittently fail with 5xx/504. Fetch it only behind an option or as an opportunistic nullable field. The database must be useful without it.
- Retry 429 and 5xx responses with exponential backoff and jitter. Treat repeated page-level body failures as warnings only if the manifest has already been saved; auth failures remain fatal.

---

## 2. Scope

### Default Spaces

The default configured set should be editable in code/config and should include the HL7 WG spaces we expect to matter for FHIR community search:

`FHIRI`, `FMG`, `FHIR`, `FCP`, `FCPCC`, `TSC`, `SGB`, `ARB`, `MnM`, `VOC`, `VMAH`, `CONF`, `TA`, `TSMG`, `PUB`, `EST`, `ITS`, `INM`, `SEC`, `PA`, `PC`, `OO`, `SD`, `CDS`, `CDA`, `EHR`, `CGW`, `HCD`, `BRR`, `ARD`, `CIC`, `IMIN`, `CIMI`, `PHAR`, `PHWG`, `HSS`, `MH`, `LHS`.

Operators can override with `--space FHIRI,OO`; `--preset fhiri` remains available for quick smoke tests. Future presets can cover affiliates, accelerators, or admin spaces if those become useful.

### Content Types

- Include `type=page` only for v1.
- Exclude attachments, blog posts, and comments for v1.
- Store attachment metadata later if it proves useful for citations, but do not fetch attachment content in the default pipeline.

### Page Kinds

Classify every page at ingest time and keep the raw signals so the classifier can be improved later:

- `minutes`: recurring calls, WGM minutes, conference-call notes.
- `agenda`: agenda pages without clear minutes content.
- `publication-request`: ballot/STU/publication request and approval pages.
- `project`: project, topic, design, or standing work pages.
- `policy`: charter, governance, voting, process, or reference pages.
- `other`: all remaining pages.

Default FTS search should include `minutes`, `agenda`, and `publication-request`. Use `--kind any` to search every indexed page.

---

## 3. SQLite Schema

Database path: `confluence/data.db` by default. Confluence page ids are numeric strings, so store them as `INTEGER PRIMARY KEY`; that makes `pages.id` an alias of SQLite `rowid` and lets FTS joins use `p.rowid = fts.rowid`, matching the Zulip join pattern.

```sql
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
  raw_json TEXT, -- opt-in local debug payload; stripped from release snapshots
  content_hash TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  fetched_at TEXT
);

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

CREATE TABLE page_refs (
  page_id INTEGER NOT NULL,
  ref_type TEXT NOT NULL,
  ref_value TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  context TEXT,
  PRIMARY KEY (page_id, ref_type, ref_value, url),
  FOREIGN KEY (page_id) REFERENCES pages(id)
);

CREATE TABLE spaces (
  space_key TEXT PRIMARY KEY,
  name TEXT,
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
```

Indexes:

```sql
CREATE INDEX idx_pages_space_kind ON pages(space_key, page_kind);
CREATE INDEX idx_pages_version_when ON pages(version_when);
CREATE INDEX idx_page_refs_value ON page_refs(ref_type, ref_value);
```

FTS triggers should keep `pages_fts` synchronized on insert/update/delete. Because this is external-content FTS and `pages.id` aliases `rowid`, search joins should look like:

```sql
SELECT p.*
FROM pages_fts fts
JOIN pages p ON p.rowid = fts.rowid
WHERE pages_fts MATCH ?;
```

---

## 4. Incremental Sync Design

### Full Sync

1. Validate auth unless `--anonymous` is set.
2. For each configured space, enumerate every page with metadata-only CQL.
3. Record a run id / `last_seen_at` timestamp as each manifest result is observed.
4. Fetch full body only when the page is missing locally or the remote `version.number` differs.
5. During a full sync only, mark pages in that space as `is_deleted=1` when they were not seen in the completed manifest run. Exclude deleted pages from search by default; add `--include-deleted` for historical queries.
6. Update `spaces.last_full_scan_at`, `last_successful_sync_at`, and `watermark_date` on success.

### Incremental Sync

1. Default to incremental mode for existing databases.
2. Per space, read `spaces.watermark_date` or derive it from `MAX(version_when)`.
3. Query with an overlap window, default 2 days, and a fixed upper bound captured at run start:
   - `lastmodified >= "YYYY-MM-DD HH:mm"`
   - `lastmodified < "YYYY-MM-DD HH:mm"`
4. Compare manifest `version.number` against local `pages.version_number`.
5. Fetch body only for new or changed pages.
6. Do not infer deletions from incremental runs. Deletions need full manifest coverage.
7. After success, update the watermark to the max observed `version.when`, stored as a timestamp string suitable for CQL.

The overlap is important because CQL filtering is minute-granular and because page edits near the end of a previous run can otherwise be missed.

---

## 5. Normalization and References

### Text Projection

Use `body.storage` as the source of truth for `plain_text`:

- Replace Confluence structured macros with compact tokens, preserving the macro name and useful parameters where practical.
- Preserve link text and link URLs.
- Strip remaining tags.
- Decode common HTML entities.
- Collapse whitespace.

Store `body_storage` and the derived `plain_text` so classification/reference extraction can be rerun without another network crawl. `raw_json` is optional debug storage behind `--keep-raw-json`; release snapshots strip it because it largely duplicates mapped fields and storage body content.

### Reference Extraction

Populate `page_refs` from title, breadcrumbs, body storage, rendered body if present, and plain text. Initial types:

- `jira`: `FHIR-56048`, `FHIR-12345`, and similar HL7 Jira keys.
- `zulip`: `https://chat.fhir.org/...` URLs.
- `github`: GitHub issue, pull request, commit, and compare URLs, especially under HL7 orgs.
- `fhir-url`: `https://hl7.org/fhir/...`, `https://build.fhir.org/...`, and `http://hl7.org/fhir/...`.
- `package`: likely package ids such as `hl7.fhir.us.core` when reliable enough.
- `confluence`: Confluence page URLs or page ids found in links.

Reference extraction must be a pure local operation so we can add new patterns later without re-scraping.

---

## 6. CLI Surface

Scripts should mirror the existing modules:

- `bun run confluence:sync -- --space FHIRI,OO`
- `bun run confluence:download -- --full --space FHIRI`
- `bun run confluence:search -- fts "FHIR-56048"`
- `bun run confluence:search -- snapshot 453920990`
- `bun run confluence:search -- refs jira FHIR-56048`
- `bun run confluence:search -- sql 'select ...'`

Common flags:

- `--db confluence/data.db`
- `--cookie-file confluence-cookie.txt`
- `--anonymous` for explicit unauthenticated probing.
- `--space FHIRI,OO` or repeated `--space` flags.
- `--full`, `--incremental`, `--since YYYY-MM-DD`, `--overlap-days 2`.
- `--limit-pages N` for safe test runs.
- `--fetch-export-view` for optional rendered body capture.
- `--keep-raw-json` for optional local debug payload capture.
- `--kind minutes|agenda|publication-request|project|policy|other|any` on search.
- `--json`, `--limit N`.

---

## 7. Release and Operations

- Publish a moving `confluence-latest` GitHub release with `confluence-data.db.gz`, matching `jira-latest` and `zulip-latest`.
- Extend `scripts/publish-db-releases.sh` so Confluence raw API payloads are stripped, then the DB is vacuumed, WAL-checkpointed, optimized, gzipped, hashed, and uploaded the same way as Jira/Zulip.
- The release script should verify `COUNT(*)` parity between `pages` and `pages_fts` before packaging.
- Document local restore and query examples in `confluence/README.md` and `skill.md` after the first complete crawl is published.

---

## 8. Immediate Implementation Slice

Build a small but real v0 that proves the design:

1. Authenticated cookie validation through `/rest/api/user/current`, failing if the cookie is not active.
2. SQLite schema, FTS table, FTS triggers, and references table.
3. Metadata-first CQL sync for incremental runs and 50-page body-expanded CQL batches for all-page full crawls, defaulting to the `wg` preset. Use `--preset fhiri` or `--space FHIRI` for quick smoke tests.
4. Body fetch with `body.storage`; optional `body.export_view` still uses per-page fetches because rendered body expansion is heavier.
5. Incremental version comparison and `--since`/`--limit-pages` options.
6. Search commands: `fts`, `snapshot`, `refs`, `stats`, and `sql`.
7. Trial run:
   - `bun run confluence:sync -- --preset fhiri --limit-pages 25`
   - `bun run confluence:search -- fts "Application Feature Framework" --kind any`
   - `bun run confluence:search -- refs jira FHIR-56048`

After this works, run a broader authenticated sync and add Confluence to release automation.
