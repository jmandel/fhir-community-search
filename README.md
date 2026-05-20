# FHIR Community Search

Local full-text search tools for FHIR community knowledge sources.

## Data Sources

| Source | Location | Content |
|--------|----------|--------|
| **Jira** | `jira/` | HL7 FHIR specification issues (jira.hl7.org) - 48k+ issues |
| **Zulip** | `zulip/` | FHIR community chat (chat.fhir.org) - 1M+ messages |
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

### Why This Approach?

- **The READMEs are comprehensive** - they contain schema details, FTS5 query syntax, useful SQL patterns, and domain-specific guidance (key experts, status values, etc.)
- **Read once, query many** - the searcher reads the README then executes many queries informed by that knowledge
- **Parallel research** - Jira and Zulip searches can happen simultaneously
- **Clean synthesis** - when presenting findings to the user, focus on the substance (what was learned) not the mechanics (which databases were queried)

### Research Workflow

1. **Spawn parallel searches** - one for Jira, one for Zulip
2. **Each searcher reads its README** to learn the tools
3. **Iterative search** - try multiple query phrasings
4. **Snapshot promising results** - get full issue/thread context
5. **Follow connections** - referenced issues, related discussions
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
```

## See Also

- [jira/README.md](jira/README.md) - Complete Jira search documentation
- [zulip/README.md](zulip/README.md) - Complete Zulip search documentation
- [spec/README.md](spec/README.md) - FHIR core and IG source/package locator

---

## Developer Notes

### Creating a New Release

Releases bundle the pre-indexed SQLite databases for easy distribution. We publish
only moving `jira-latest` and `zulip-latest` releases (tags are data-only, not tied
to git); the titles include the actual data date.

```bash
# Compress databases (gzip is widely available)
gzip -9 -c jira/data.db > jira-data.db.gz
gzip -9 -c zulip/data.db > zulip-data.db.gz

DATE=$(date -u +%Y-%m-%d)
NOTES_JIRA=$'Snapshot date (UTC): '"$DATE"$'\\nAsset: jira-data.db.gz (gzip-compressed SQLite)\\nDownload: https://github.com/jmandel/fhir-community-search/releases/download/jira-latest/jira-data.db.gz'
NOTES_ZULIP=$'Snapshot date (UTC): '"$DATE"$'\\nAsset: zulip-data.db.gz (gzip-compressed SQLite)\\nDownload: https://github.com/jmandel/fhir-community-search/releases/download/zulip-latest/zulip-data.db.gz'

# Jira latest release (create once if missing, then upload/retitle)
gh release view jira-latest >/dev/null 2>&1 || \
  gh release create jira-latest jira-data.db.gz \
    --title "FHIR Community Search - Jira Data - ${DATE}" \
    --notes "$NOTES_JIRA"
gh release upload jira-latest jira-data.db.gz --clobber
gh release edit jira-latest --title "FHIR Community Search - Jira Data - ${DATE}" --notes "$NOTES_JIRA"

# Zulip latest release (create once if missing, then upload/retitle)
gh release view zulip-latest >/dev/null 2>&1 || \
  gh release create zulip-latest zulip-data.db.gz \
    --title "FHIR Community Search - Zulip Data - ${DATE}" \
    --notes "$NOTES_ZULIP"
gh release upload zulip-latest zulip-data.db.gz --clobber
gh release edit zulip-latest --title "FHIR Community Search - Zulip Data - ${DATE}" --notes "$NOTES_ZULIP"
```

### Updating Data

```bash
# Initial Jira download (requires session cookies)
bun run jira:download --cookie "JSESSIONID=xxx; seraph.rememberme.cookie=xxx"

# Incremental Jira update from the previous successful run
bun run jira:download --cookie-file jira-cookie.txt --incremental

# Initial Zulip download (requires API key)
bun run zulip:download --email you@example.com --api-key YOUR_KEY

# Incremental Zulip update from the previous message cursor
bun run zulip:download --cred-file ~/.zuliprc --incremental
```

Jira incremental updates poll HL7 Jira Server's `/rest/api/2/search` with a
bounded `updated >= ... AND updated < ...` JQL window and a small overlap.
Zulip incremental updates walk public-channel messages from the stored global
message ID cursor and maintain FTS incrementally with SQLite triggers.

After updating, create a new release with fresh database snapshots.
