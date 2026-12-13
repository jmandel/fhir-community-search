# The community collection

All collectors write to one private SQLite database, `exports/community.db`. Public downloads use separate read paths in `jira/`, `confluence/` and `zulip/`. Keep the collection and its SQLite sidecars outside any web root. Use SQLite backup or VACUUM INTO for a consistent copy while writers are running.

## Collect

Use Bun, Node 24 or newer with node:sqlite and Zstandard, and Linux flock. Run `bun install` for the browser client. Use an authorized Chromium session on a loopback debugging endpoint for authenticated reads. Initialize once before starting any workers.

```sh
bun run db:init
bun run confluence:sync -- --preset all --full --via-cdp http://localhost:9222
bun run jira:download --cookie-from-cdp http://localhost:9222 --projects FHIR,HTA,UP,PSS
bun run zulip:download --cred-file ~/.zuliprc
bun run archive
```

Repeat a full Confluence scan before preparing a release. Incremental sync can miss permission changes on unedited pages. Jira refreshes whole projects, stages rows in connection-local temporary tables and commits replacements together. A failed run leaves the last committed projects available. Use `--projects UP` for a single project. Zulip supports `--incremental`.

## Query

Set `FHIR_CONFLUENCE_DB`, `FHIR_JIRA_DB` or `FHIR_ZULIP_DB` to the collection path for private CLI searches. For example, `FHIR_JIRA_DB=exports/community.db bun run jira:search stats`. Use the same database connection for joins across sources.

| Source | Tables |
| --- | --- |
| Confluence | pages, spaces, page_refs, comments, users, templates, attachments, excluded_pages, sync_runs |
| Source responses and markup | raw_items, page_macros, page_elements |
| Earlier page versions | revisions, expanded |
| Attachment transfers | file_transfers, attachment_blobs |
| Jira | issues, projects, restricted, field_index, filters, filter_dependencies, raw |
| Zulip | streams, messages |
| Derived indexes and cursors | pages_fts, issues_fts, messages_fts, loader_state |

`revisions` uses the page ID and version number. A status of 200 has a Zstandard JSON body. A gap established by a complete version listing has status 204. A missing row remains unverified. `raw_items` stores Zstandard JSON and Jira `raw` stores gzip JSON.

Join `file_transfers` to `attachment_blobs` by SHA-256. The versioned file key is `cf-att-<attachment id>-v<version>`. A blob stores the original bytes or Zstandard when that saves at least 5%. The digest always identifies the original bytes.

## Publish

The [release policy](../scripts/release-policy.json) pins the Confluence spaces, Jira projects and Jira fields to the existing public scope. The [projector](../scripts/project-release.ts) reads the collection in a transaction and writes only selected rows and columns into an empty database. Each output has its own rebuilt search index. Raw responses, revision bodies, transfers, filters, credentials and collection cursors are excluded. A public download cannot reconstruct the full private collection.

Run `bun run db:release confluence --no-upload` to inspect a local candidate. The equivalent Jira and Zulip commands take `jira` and `zulip`. Confirm current publication permissions before uploading. A previous inclusion establishes scope, not continuing authorization.
