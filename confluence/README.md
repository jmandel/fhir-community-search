# HL7 Confluence Search

Local SQLite mirror of HL7 Confluence pages: WG pages, minutes, agendas, publication requests, and (with `--preset all`) every global space except a short denylist. Besides searchable text, the database keeps what a page port needs (storage XHTML, page tree, labels, versions and authors, comments, attachment metadata, space home pages and templates); `export-port.ts` writes it out in the layout Stoke's Confluence port reads.

## Setup

Search reads `confluence/data.db` by default. Point `FHIR_CONFLUENCE_DB` at `exports/community.db` to search the private collection. See the [collection guide](../exports/README.md).

```bash
# Download published snapshot after `confluence-latest` is available.
curl -fL "https://github.com/jmandel/fhir-community-search/releases/download/confluence-latest/confluence-data.db.gz" | gzip -dc > confluence/data.db
```

### Sessions

The loader refuses to scrape anonymously unless `--anonymous` is passed. It needs a signed-in session, from one of:

- `--via-cdp http://localhost:9222`: issue the GETs from a dedicated background tab of a running Chromium (started with `--remote-debugging-port=9222` and signed in to confluence.hl7.org). **This is the option that works today**: confluence.hl7.org's AWS WAF answers requests from outside a browser with a "Human Verification" page even when the session cookies are valid. The loader opens its own tab, never touches other tabs, issues only GETs, and closes the tab on exit. No cookie leaves the browser.
- `--cookie-from-cdp http://localhost:9222`: read the confluence.hl7.org cookies from that browser over the DevTools protocol (`Storage.getCookies`, browser target, no tab) and send them with `fetch`. The cookies stay in memory; they are never written to disk or logs (only cookie names are ever printed). Works for sites without a browser-bound WAF; on Confluence it currently stops at the WAF check.
- `--cookie-file <path>` (default `confluence-cookie.txt`): raw `Cookie:` header, a header line, or browser "Copy as cURL". Same WAF caveat.

```bash
# Every space except the denylist, full crawl (first run).
bun run confluence:sync -- --preset all --full --via-cdp http://localhost:9222

# Incremental update from per-space watermarks.
bun run confluence:sync -- --preset all --via-cdp http://localhost:9222

# Quick smoke test.
bun run confluence:sync -- --space FHIRI --limit-pages 25 --via-cdp http://localhost:9222
```

### Collection and release scope

The full crawl excludes Board, internal, configuration and test spaces. Its manifest checks read restrictions on pages and ancestors. Restricted pages contribute exclusion records only. Repeat a full scan before publication to pick up inherited changes. A separate [release allowlist](../scripts/release-policy.json) limits public snapshots to the existing 28 spaces. Public snapshots contain pages and references. Comments, user records, attachments, revisions and raw responses stay in the collection.

### Request budget

Requests go through one pool: at most `--concurrency` (default 2, max 4) in flight, at least `--request-delay-ms` (default 1000, so at most one request per second) between request starts, exponential backoff on 429/5xx (honouring `Retry-After`). The first WAF human-verification page, or any HTML answer to a JSON request, stops the run with a message. Page sizes are the largest the server honours: 200 for page manifests and attachment listings, 50 for searches that expand `body.storage` (pages and comments). The run ends with the request count and wall time.

Optional flags: `--skip-comments`, `--skip-attachments`, `--skip-templates`, `--fetch-export-view` (one request per page), `--reprocess-skipped` (recompute text and refs without refetching).

## Search

```bash
# Full-text search. Default kind filter is minutes, agenda, publication-request.
bun run confluence:search -- fts "Application Feature Framework"

# Search all page kinds.
bun run confluence:search -- fts "FHIR-54993" --kind any

# Find pages mentioning an external reference.
bun run confluence:search -- refs jira FHIR-54993

# Render one page with metadata, references, and normalized text.
bun run confluence:search -- snapshot 453905263

# Private snapshots can also include comments and attachments.
bun run confluence:search -- stats

# Raw SQL escape hatch.
bun run confluence:search -- sql "SELECT space_key, page_kind, COUNT(*) FROM pages GROUP BY 1,2"
```

## Private collection schema

Schema version 2 (`PRAGMA user_version`; also `loader_state.schema_version`). A v1 database is migrated in place on the next sync: the new columns and tables are added, and v1 pages are refetched once to fill them.

`pages.id` is `INTEGER PRIMARY KEY`, so it aliases SQLite `rowid`. The FTS table is external-content:

```sql
SELECT p.*
FROM pages_fts fts
JOIN pages p ON p.rowid = fts.rowid
WHERE pages_fts MATCH 'FHIR-54993';
```

| Table | Contents |
|---|---|
| `pages` | One row per page: `body_storage` (raw storage XHTML), `plain_text`, `parent_id`, `ancestors_json`, `position`, `labels_json` / `labels_full_json` (with prefixes), `version_number`, `version_when`, `version_by` / `version_by_key`, `version_message`, `created_at`, `creator_key` / `creator_name`, `page_kind`, `url`, `is_deleted` |
| `page_refs` | References extracted from each page: Jira keys, Zulip, GitHub, FHIR URLs, packages, Confluence links |
| `comments` | Page comments: `body_storage`, `plain_text`, `author_key` / `author_name`, `created_at`, version, `parent_comment_id` (replies), `location` (`footer` / `inline`), `inline_selection`, `resolution` |
| `attachments` | Attachment metadata only: `title`, `media_type`, `file_size`, `comment`, version and author, `download_path` (relative to https://confluence.hl7.org) |
| `templates` | Space templates (`/rest/experimental/template/page`): name, description, type, blueprint `original_module_key`, `body_storage` |
| `users` | `user_key`, `username`, `display_name` of authors, editors and commenters (no emails) |
| `spaces` | Name, description, `homepage_id`, `excluded_reason` (NULL when crawled), `checked_at`, watermarks, page counts |
| `excluded_pages` | Ids of read-restricted pages that were deliberately not stored, with the reason |

Published snapshots omit `pages.raw_json` (no longer written; the raw archive below replaces it).

### Local raw archive (never published)

The collector stores source responses and macro indexes in the same private SQLite database as the pages. Use `--no-raw` to skip raw capture.

| Table | Contents |
|---|---|
| `raw_items` | Every page, comment, attachment, template and space REST response as returned, with all requested expands, as zstd-compressed JSON (`data`; `json_bytes` = uncompressed size), keyed by (`kind`, `id`), with `space_key`, `page_id`, `version` |
| `page_macros` | One row per structured macro in each page's storage: `macro_name`, `params_json` (its own `ac:parameter` values; markup-valued ones as inner XML), `parent_seq` (enclosing macro), `has_body` |
| `page_elements` | Per page, the count of each `ac:` / `ri:` / `at:` element type |

```sql
-- Which macros, how often, on how many pages
SELECT macro_name, COUNT(*) AS uses, COUNT(DISTINCT page_id) AS pages FROM page_macros GROUP BY 1 ORDER BY 2 DESC;
-- Parameters used by the jira macro
SELECT json_each.key, COUNT(*) FROM page_macros, json_each(params_json) WHERE macro_name = 'jira' GROUP BY 1;
```

Decode a raw item with `Bun.zstdDecompressSync(row.data)`. The loader stops when the archive passes `--raw-max-gb` (default 5).

### Export for Stoke's Confluence port

```bash
bun run confluence:export-port -- [--out /path/to/export] [--space FHIRI,FMG]   # default out: exports/confluence/port/<spaces or all>
bun scripts/port-confluence.ts http://localhost:18081/fhir --export /path/to/export --dry-run   # in jirafhir
```

This writes `pages/<id>.json` (REST-shaped: `body.storage`, `version.by`, `history.createdBy`, `ancestors`, `extensions.position`, `metadata.labels`, `children.attachment`), `comments/<pageId>.json`, `templates/<SPACE>.json`, `users/<userKey>.json`, `spaces.json` (with `homepage.id`) and `meta.json`. Every page and ancestor carries an empty `restrictions.read` (the database never holds a read-restricted page, and the port refuses pages without the field). It does not write attachment binaries (`binaries/index.json` is empty, so images become links to Confluence through each attachment's `_links.download`) or `views/` (rendered vote results).

## Incremental Behavior

Incremental sync queries each space using a half-open CQL window:

```cql
lastmodified >= "watermark-minus-overlap"
AND lastmodified < "this-run-started"
```

The bounds use Confluence's supported `yyyy-MM-dd HH:mm` date-time format. The loader keeps the default 2-day overlap, compares remote `version.number` to the local row, and refetches bodies only for new or changed pages. It does not infer deletions; deletion marking requires a full manifest run.

Each space is crawled in this order: (1) a metadata manifest (200 per request) with versions, ancestors and read restrictions; (2) the restriction filter; (3) bodies for new or changed pages, by CQL search with `body.storage` expansion (50 per request) when that is cheaper than one request per changed page, otherwise per page; (4) comments and attachments over the same CQL window; (5) templates. Comments and attachments use the same `lastmodified` window as pages, so incremental runs pick up new comments and files. Full runs also delete comments and attachments that disappeared and mark missing pages deleted.
