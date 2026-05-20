# HL7 Confluence Search

Local SQLite mirror of HL7 Confluence WG pages, minutes, agendas, and publication requests.

## Setup

```bash
# Download published snapshot after `confluence-latest` is available.
curl -L "https://github.com/jmandel/fhir-community-search/releases/download/confluence-latest/confluence-data.db.gz" | gzip -dc > confluence/data.db
```

For live updates, put active Confluence cookies in `confluence-cookie.txt`. The loader refuses to scrape anonymously unless `--anonymous` is passed.

```bash
# Full authenticated WG-space crawl.
bun run confluence:sync -- --preset wg --full

# Incremental update from per-space watermarks.
bun run confluence:sync

# Quick smoke test.
bun run confluence:sync -- --preset fhiri --limit-pages 25

# Optional local debugging: keep raw Confluence REST payloads.
bun run confluence:sync -- --keep-raw-json
```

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

# Raw SQL escape hatch.
bun run confluence:search -- sql "SELECT space_key, page_kind, COUNT(*) FROM pages GROUP BY 1,2"
```

## Schema Notes

`pages.id` is `INTEGER PRIMARY KEY`, so it aliases SQLite `rowid`. The FTS table is external-content:

```sql
SELECT p.*
FROM pages_fts fts
JOIN pages p ON p.rowid = fts.rowid
WHERE pages_fts MATCH 'FHIR-54993';
```

`page_refs` stores extracted references such as Jira issue keys, Zulip URLs, GitHub URLs, FHIR URLs, and Confluence links.

Published snapshots omit `pages.raw_json` to keep the SQLite file smaller. The loader still stores Confluence storage HTML, normalized plain text, metadata, references, and FTS rows. Use `--keep-raw-json` only for local debugging when the exact REST response is needed.

## Incremental Behavior

Incremental sync queries each space using a half-open CQL window:

```cql
lastmodified >= "watermark-minus-overlap"
AND lastmodified < "this-run-started"
```

The bounds use Confluence's supported `yyyy-MM-dd HH:mm` date-time format. The loader keeps the default 2-day overlap, compares remote `version.number` to the local row, and refetches bodies only for new or changed pages. It does not infer deletions; deletion marking requires a full manifest run.

For all-page full crawls, the loader uses CQL search with `body.storage` expansion in 50-page batches. This is Confluence Data Center's practical bulk-body path and is much faster than one page-body request per page. `--request-delay-ms` is an optional pacing delay after each Confluence HTTP request.
