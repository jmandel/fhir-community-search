# FHIR Spec Locate

Local spec lookup for FHIR core and Implementation Guides. This source is different from Jira and Zulip: the primary output is a stable path on disk that can be searched with normal tools.

## Model

`spec:sync` builds a lightweight catalog from:

- FHIR core package history: `https://hl7.org/fhir/package-list.json`
- QAS-derived HL7 IG package histories, such as `<IG base>/package-list.json`
- IG package feed registry: `https://github.com/FHIR/ig-registry/blob/master/package-feeds.json`
- CI build metadata: `https://build.fhir.org/ig/qas.json`

The catalog is metadata only. It records package ids, versions, publication dates, package URLs, and source repo claims found in QAS.

For published IGs, QAS is used as a package-id to GitHub source claim map. If multiple QAS rows claim the same package id, the resolver prefers a claim in the `HL7` GitHub org, then scores branch and repo-name matches. If no matching `HL7/*` source claim exists, source is considered unknown and locate falls back to the package artifact.

## Cache Layout

```text
.cache/fhir-spec-search/
  catalog/
    catalog.json
    raw/
  repos/github.com/HL7/<repo>.git
  packages/<package-id>/<version>/package.tgz
  trees/source/<package-id>/<version>-<commit>/
  trees/package/<package-id>/<version>/
  leases/
  locks/
```

Bare git mirrors are shared. Materialized source and package trees are version-specific and can be garbage-collected.

## Sync

```bash
bun run spec:sync catalog
bun run spec:sync catalog --qas-limit 3 --published-limit 20
bun run spec:sync catalog --qas-limit all --published-limit all --feed-limit all
bun run spec:sync repos --repo-limit 4
bun run spec:sync all --repo-limit 4
```

The initial defaults keep published feed scanning narrow, while retaining QAS source claims for all HL7 packages:

- `--qas-limit all`
- `--package-list-limit all`
- `--published-limit 20`
- `--since-months 6`
- `--feed-mask hl7.fhir.*`
- `--feed-limit all`

`spec:sync catalog` and `spec:sync all` also remove expired, unpinned materialized trees unless `--no-gc` is supplied.

## Locate

```bash
bun run spec:locate core r4
bun run spec:locate core latest
bun run spec:locate hl7.fhir.us.core current
```

Locate resolves the requested spec/version, materializes files if needed, records a lease, and prints a path:

```text
Path: .cache/fhir-spec-search/trees/source/hl7.fhir.uv.termchangeset/1.0.0-3b539799282a

Use:
  rg "your text" <path>
  git -C <path> grep "your text"
```

By default, locate prefers source/git when a source repository is known. For FHIR core and most HL7 IG history questions, use plain `spec:locate` and inspect the returned path with `rg`, `git grep`, `git log`, or `git blame`.

Resolution kinds:

| Kind | Meaning |
|------|---------|
| `branch-head` | CI/current build located from a known source branch |
| `date-matched commit` | Published package matched to the source branch before the publication date |
| `package` | Source could not be located; using the published package artifact |

For FHIR core, the first source locate may clone the large `HL7/fhir` mirror. Progress is printed to stderr. Use package mode only when you specifically need the generated published package surface, and verify that the package contains the artifact you need:

```bash
bun run spec:locate hl7.fhir.core 6.0.0-ballot3 --mode package
```

If a package tree is sparse or lacks the expected generated JSON, use the source path from plain `spec:locate` for history and use canonical published URLs for publication-surface checks.

## Inspect Without Materializing

```bash
bun run spec:resolve core r4
bun run spec:resolve hl7.fhir.us.pacio-toc latest
bun run spec:list
bun run spec:list hl7.fhir.core
```

## Cache Cleanup

```bash
bun run spec:gc --dry-run
bun run spec:gc
bun run spec:locate core r4 --lease 24h
bun run spec:locate core r4 --pin
```

Leases default to 7 days. Pinned trees are not removed by GC. Bare repo mirrors are not removed by GC.

## Optional Convenience Grep

The main workflow is still `locate -> rg`. A convenience wrapper exists for quick checks:

```bash
bun run spec:grep hl7.fhir.uv.termchangeset current "CodeSystem"
```
