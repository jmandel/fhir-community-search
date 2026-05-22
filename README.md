# FHIR Community Search

Local full-text search tools for FHIR community knowledge sources.

## Data Sources

| Source | Location | Content |
|--------|----------|--------|
| **Jira** | `jira/` | Selected HL7 Jira projects (FHIR, HTA, and UP by default) from jira.hl7.org - 50k+ issues |
| **Zulip** | `zulip/` | FHIR community chat (chat.fhir.org) public-channel messages |
| **Confluence** | `confluence/` | HL7 WG pages/minutes/publication requests (confluence.hl7.org) |
| **Spec** | `spec/` | FHIR core and IG package/source locator |

Each source has its own README with:
- Full database schema
- CLI commands and options
- SQL query examples
- Search strategies and best practices

## For LLM Orchestrators: Delegating Research

When researching FHIR topics, **delegate searches** to explore each data source (ideally in parallel). Each search task needs:

1. **The high-level research question** (what you're trying to learn)
2. **Instructions to read the relevant README first** before writing queries

### Example Task Instructions

**For Jira research:**
```
Research question: [YOUR QUESTION HERE]

Before searching:
1. Read jira/README.md thoroughly to understand the schema, CLI commands, and search strategies
2. Note the "Search → Snapshot → Explore" methodology

Then search iteratively, trying multiple phrasings. Take snapshots of promising issues to read full context including comments. Report back findings relevant to the research question.
```

**For Zulip research:**
```
Research question: [YOUR QUESTION HERE]

Before searching:
1. Read zulip/README.md thoroughly to understand the schema, CLI commands, and search strategies  
2. Note the key streams and expert users to watch for

Then search iteratively, trying multiple phrasings. Snapshot promising threads to read full conversations. Report back findings relevant to the research question.
```

**For spec research:**
```
Research question: [YOUR QUESTION HERE]

Before searching:
1. Read spec/README.md to understand package catalog sync, source/package resolution, leases, and GC.
2. Use spec:resolve first when version naming is ambiguous.

Then use spec:locate to get a stable local path and inspect it with rg/git grep. Report whether the path was source, date-matched source, or package fallback.
```

**For Confluence research:**
```
Research question: [YOUR QUESTION HERE]

Before searching:
1. Read confluence/README.md to understand page kinds, references, CLI commands, and caveats
2. Prefer minutes/publication-request pages for decision history

Then search full text and references. Snapshot promising pages to read the actual minutes or publication request.
```

### Why This Approach?

- **The READMEs are comprehensive** - they contain schema details, FTS5 query syntax, useful SQL patterns, and domain-specific guidance (key experts, status values, etc.)
- **Read once, query many** - the searcher reads the README then executes many queries informed by that knowledge
- **Parallel research** - Jira, Zulip, Confluence, and spec/source searches can happen simultaneously
- **Clean synthesis** - when presenting findings to the user, focus on the substance (what was learned) not the mechanics (which databases were queried)

### Research Workflow

1. **Spawn parallel searches** - usually Jira, Zulip, Confluence, and spec/source when each is relevant
2. **Each searcher reads its README** to learn the tools
3. **Iterative search** - try multiple query phrasings
4. **Snapshot promising results** - get full issue/thread/page context
5. **Follow connections** - referenced issues, pages, and discussions
6. **Synthesize findings** - combine results into a coherent answer for the user (no need to mention the underlying search mechanics)

## Quick Reference (for humans)

```bash
# Jira
bun run jira:search fts "your query"
bun run jira:search snapshot FHIR-XXXXX
bun run jira:search --help

# Zulip
bun run zulip:search fts "your query"
bun run zulip:search snapshot stream "topic"
bun run zulip:search --help

# Spec
bun run spec:sync catalog
bun run spec:resolve core r4
bun run spec:locate core r4
bun run spec:list

# Confluence
bun run confluence:search fts "your query"
bun run confluence:search refs jira FHIR-XXXXX
bun run confluence:search snapshot PAGE_ID
```

## See Also

- [jira/README.md](jira/README.md) - Complete Jira search documentation
- [zulip/README.md](zulip/README.md) - Complete Zulip search documentation
- [confluence/README.md](confluence/README.md) - Complete Confluence search documentation
- [confluence/PLAN.md](confluence/PLAN.md) - Confluence scraper design and scope
- [spec/README.md](spec/README.md) - FHIR core and IG source/package locator

---

## Developer Notes

### Creating a New Release

Releases bundle the pre-indexed SQLite databases for easy distribution. We publish
only moving `jira-latest`, `zulip-latest`, and `confluence-latest` releases
(tags are data-only, not tied to git); the titles include the actual data date.

```bash
# Vacuum, gzip, verify FTS counts, and clobber-upload all assets.
bun run db:release

# Or publish only one stream.
bun run db:release jira
bun run db:release zulip
bun run db:release confluence

# Prepare local gzip files and print release metadata without uploading.
bun run db:release --no-upload
bun run db:release --dry-run
```

The release script runs `PRAGMA wal_checkpoint(TRUNCATE)`, `VACUUM`, and
`PRAGMA optimize` before compression. For Confluence, it also strips
`pages.raw_json` before vacuuming because the mapped fields, storage body,
normalized text, references, and FTS rows are the useful release payload. Keep
this ordering: strip release-only duplicate payloads first, vacuum second, gzip
third, then upload with `--clobber` so the moving release asset URL keeps
working while the bytes are replaced.

### Updating Data

```bash
# Initial Jira download for the default project scope, FHIR, HTA, and UP (requires session cookies)
bun run jira:download --cookie "JSESSIONID=xxx; seraph.rememberme.cookie=xxx"

# Incremental Jira update from the previous successful run
bun run jira:download --cookie-file jira-cookie.txt --incremental

# Initial Zulip download (requires API key)
bun run zulip:download --email you@example.com --api-key YOUR_KEY

# Incremental Zulip update from the previous message cursor
bun run zulip:download --cred-file ~/.zuliprc --incremental

# Initial Confluence WG-space crawl (requires active Confluence cookies)
bun run confluence:sync -- --preset wg --full

# Incremental Confluence update from per-space watermarks
bun run confluence:sync
```

Jira incremental updates poll HL7 Jira Server's `/rest/api/2/search` with a
bounded `updated >= ... AND updated < ...` JQL window across the shared
regular project scope, formatted in the authenticated user's Jira time zone,
and a small overlap.
Zulip incremental updates walk public-channel messages from the stored global
message ID cursor and maintain FTS incrementally with SQLite triggers. The
Zulip loader omits high-volume bot notification/crawler streams by default; use
`--include-noisy-streams` only when rebuilding a full archival database.
Confluence incremental updates query pages in a half-open `lastmodified`
window, from each space watermark minus overlap up to the current run start,
then refetch bodies only for new or version-changed pages.

After updating, create a new release with fresh database snapshots.
