/**
 * FHIR Spec Catalog Sync CLI
 *
 * Refreshes lightweight metadata for FHIR core, recent HL7-published IGs,
 * and a limited sample of build.fhir.org CI IGs. Content checkouts are not
 * created here unless the repos command is requested.
 */

import { parseArgs } from "util";
import {
  DEFAULT_CACHE_DIR,
  SpecCatalog,
  SpecEntry,
  cachePath,
  cloneOrUpdateRepo,
  ensureCache,
  fetchText,
  gcExpired,
  limitItems,
  loadCatalog,
  parseLimit,
  parseQasRepo,
  parseRssItems,
  writeJson,
  xmlTag,
} from "./lib";

const CORE_PACKAGE_LIST_URL = "https://hl7.org/fhir/package-list.json";
const QAS_URL = "https://build.fhir.org/ig/qas.json";
const FEED_REGISTRY_URL =
  "https://raw.githubusercontent.com/FHIR/ig-registry/master/package-feeds.json";

interface FeedSource {
  name: string;
  url: string;
}

interface FeedRegistry {
  feeds?: FeedSource[];
  "package-restrictions"?: Array<{ mask: string; feeds: string[] }>;
}

interface QasRow {
  "package-id"?: string;
  "ig-ver"?: string;
  version?: string;
  title?: string;
  name?: string;
  url?: string;
  repo?: string;
  status?: string;
  date?: string | null;
  dateISO8601?: string | null;
  errs?: number;
  warnings?: number;
}

interface QasSourceClaim {
  packageId: string;
  version?: string;
  title?: string;
  url?: string;
  packageUrl?: string;
  sourceRepo: string;
  sourceBranch: string;
  sourcePath: string;
  status?: string;
  date?: string;
}

interface QasSourceClaims {
  bestByPackage: Map<string, QasSourceClaim>;
  bestByPackageVersion: Map<string, Map<string, QasSourceClaim>>;
  all: QasSourceClaim[];
}

function knownCoreAliases(version: string, sequence?: string): string[] {
  const aliases = new Set<string>();
  const seq = sequence?.toLowerCase();
  if (seq) aliases.add(seq);
  if (version === "current") {
    aliases.add("current");
    aliases.add("ci");
  }
  if (version === "1.0.2") {
    aliases.add("r2");
    aliases.add("dstu2");
  }
  if (version === "3.0.2") {
    aliases.add("r3");
    aliases.add("stu3");
  }
  if (version === "4.0.1") aliases.add("r4");
  if (version === "4.3.0") aliases.add("r4b");
  if (version === "5.0.0") aliases.add("r5");
  return [...aliases];
}

function publicationUrlFromPackageUrl(packageUrl: string): string {
  return packageUrl.replace(/\/(?:package|[^/]+)\.tgz$/i, "");
}

function coreRegistryPackageId(version: string, sequence?: string): string | undefined {
  const key = (sequence || "").toLowerCase().replace(/\s+/g, "");
  if (key === "r6") return "hl7.fhir.r6.core";
  if (key === "r5") return "hl7.fhir.r5.core";
  if (key === "r4b") return "hl7.fhir.r4b.core";
  if (key === "r4") return "hl7.fhir.r4.core";
  if (key === "stu3") return "hl7.fhir.r3.core";
  if (key === "dstu2") return "hl7.fhir.r2.core";
  if (version.startsWith("6.")) return "hl7.fhir.r6.core";
  if (version.startsWith("5.")) return "hl7.fhir.r5.core";
  if (version === "4.3.0" || version.startsWith("4.3.")) return "hl7.fhir.r4b.core";
  if (version.startsWith("4.")) return "hl7.fhir.r4.core";
  if (version.startsWith("3.")) return "hl7.fhir.r3.core";
  if (version.startsWith("1.")) return "hl7.fhir.r2.core";
  return undefined;
}

function corePackageUrl(version: string, sequence?: string): string | undefined {
  if (version === "current") return undefined;
  const packageId = coreRegistryPackageId(version, sequence);
  return packageId ? `https://packages2.fhir.org/packages/${packageId}/${version}` : undefined;
}

function isoDate(value: string | undefined | null): string | undefined {
  if (!value || value === "n/a") return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString();
}

async function buildCoreEntries(cacheDir: string): Promise<SpecEntry[]> {
  const text = await fetchText(CORE_PACKAGE_LIST_URL);
  writeJson(cachePath(cacheDir, "catalog", "raw", "core-package-list.json"), JSON.parse(text));
  const doc = JSON.parse(text);
  const packageId = doc["package-id"] || "hl7.fhir.core";
  const canonical = doc.canonical;
  const title = doc.title || "FHIR Core";

  return (doc.list || []).map((item: any) => ({
    packageId,
    version: String(item.version),
    aliases: knownCoreAliases(String(item.version), item.sequence),
    title,
    canonical,
    kind: "core",
    status: item.status,
    sequence: item.sequence,
    current: Boolean(item.current) || item.version === "current",
    date: item.date && item.date !== "n/a" ? String(item.date) : undefined,
    url: item.path,
    packageUrl: corePackageUrl(String(item.version), item.sequence),
    sourceRepo: "HL7/fhir",
    sourceBranch: "master",
    provenance: CORE_PACKAGE_LIST_URL,
  } satisfies SpecEntry));
}

async function buildQasEntries(cacheDir: string, qasLimit: number | "all"): Promise<SpecEntry[]> {
  const text = await fetchText(QAS_URL);
  writeJson(cachePath(cacheDir, "catalog", "raw", "qas.json"), JSON.parse(text));
  const rows = JSON.parse(text) as QasRow[];
  const claimsByPackage = new Map<string, QasRow[]>();
  for (const row of rows) {
    if (!row["package-id"]) continue;
    const parsedRepo = parseQasRepo(row.repo);
    if (!parsedRepo || !parsedRepo.fullName.startsWith("HL7/")) continue;
    const list = claimsByPackage.get(row["package-id"]) || [];
    list.push(row);
    claimsByPackage.set(row["package-id"], list);
  }

  const selectedRows = [...claimsByPackage.entries()]
    .map(([packageId, rowsForPackage]) => pickBestQasClaim(packageId, rowsForPackage))
    .sort((a, b) => Date.parse(b.dateISO8601 || b.date || "") - Date.parse(a.dateISO8601 || a.date || ""));

  return limitItems(selectedRows, qasLimit).map((row) => {
    const parsedRepo = parseQasRepo(row.repo);
    const url = row.url?.replace(/\/+$/, "");
    return {
      packageId: row["package-id"]!,
      version: row["ig-ver"] || "current",
      aliases: ["current", "ci"],
      title: row.title || row.name,
      kind: "qas",
      status: row.status,
      current: true,
      fhirVersion: row.version,
      date: row.dateISO8601 || row.date || undefined,
      url,
      packageUrl: qasPackageUrl(parsedRepo!.sourcePath),
      sourceRepo: parsedRepo!.fullName,
      sourceBranch: parsedRepo!.branch,
      sourcePath: parsedRepo!.sourcePath,
      provenance: QAS_URL,
    } satisfies SpecEntry;
  });
}

function packageListUrlFromQasClaim(claim: QasSourceClaim): string | undefined {
  if (!claim.url) return undefined;
  const base = claim.url.replace(/\/ImplementationGuide\/[^/]+\/?$/i, "").replace(/\/+$/, "");
  if (base === claim.url) return undefined;
  return `${base}/package-list.json`;
}

async function buildPackageListEntries(
  cacheDir: string,
  qasClaims: QasSourceClaims,
  packageListLimit: number | "all",
): Promise<{ entries: SpecEntry[]; urls: string[] }> {
  const entries: SpecEntry[] = [];
  const claims = [...qasClaims.bestByPackage.values()]
    .filter((claim) => packageListUrlFromQasClaim(claim))
    .sort((a, b) => Date.parse(b.date || "") - Date.parse(a.date || ""));
  const packageListUrls = limitItems(
    [...new Set(claims.map((claim) => packageListUrlFromQasClaim(claim)!).filter(Boolean))],
    packageListLimit,
  );

  const packageLists: Array<{ url: string; doc: any }> = [];
  for (let index = 0; index < packageListUrls.length; index += 8) {
    const batch = await Promise.all(
      packageListUrls.slice(index, index + 8).map(async (url) => {
        try {
          const text = await fetchText(url);
          return { url, doc: JSON.parse(text) };
        } catch (error: any) {
          console.warn(`Skipping package-list ${url}: ${error.message}`);
          return null;
        }
      }),
    );
    packageLists.push(...batch.filter((item): item is { url: string; doc: any } => item !== null));
  }

  for (const { url, doc } of packageLists) {
    try {
      writeJson(cachePath(cacheDir, "catalog", "raw", `package-list-${entriesSafeName(doc["package-id"] || url)}.json`), doc);
    } catch (error: any) {
      console.warn(`Skipping package-list ${url}: could not cache metadata: ${error.message}`);
      continue;
    }

    const packageId = doc["package-id"];
    if (!packageId) continue;
    const defaultSource = qasClaims.bestByPackage.get(packageId);
    const canonical = doc.canonical;
    const title = doc.title || packageId;

    for (const item of doc.list || []) {
      const version = String(item.version);
      const path = item.path ? String(item.path).replace(/\/+$/, "") : undefined;
      const isCurrentBuild = version === "current" || item.status === "ci-build";
      const source = qasSourceForVersion(qasClaims, packageId, version) || defaultSource;
      entries.push({
        packageId,
        version,
        aliases: isCurrentBuild ? ["current", "ci"] : [],
        title,
        canonical,
        kind: isCurrentBuild ? "qas" : "published",
        status: item.status,
        current: Boolean(item.current) || isCurrentBuild,
        sequence: item.sequence,
        fhirVersion: item.fhirversion || item.fhirVersion,
        date: isoDate(item.date) || (isCurrentBuild ? defaultSource?.date : undefined),
        url: path,
        packageUrl: path ? `${path}/package.tgz` : undefined,
        sourceRepo: source?.sourceRepo,
        sourceBranch: source?.sourceBranch,
        sourcePath: source?.sourcePath,
        provenance: url,
      } satisfies SpecEntry);
    }
  }

  return { entries, urls: packageListUrls };
}

async function buildQasSourceClaims(cacheDir: string): Promise<QasSourceClaims> {
  const text = await fetchText(QAS_URL);
  const rows = JSON.parse(text) as QasRow[];
  const claimsByPackage = new Map<string, QasRow[]>();
  for (const row of rows) {
    if (!row["package-id"]) continue;
    const parsedRepo = parseQasRepo(row.repo);
    if (!parsedRepo || !parsedRepo.fullName.startsWith("HL7/")) continue;
    const list = claimsByPackage.get(row["package-id"]) || [];
    list.push(row);
    claimsByPackage.set(row["package-id"], list);
  }

  const selected = new Map<string, QasSourceClaim>();
  const selectedByVersion = new Map<string, Map<string, QasSourceClaim>>();
  const all: QasSourceClaim[] = [];
  for (const [packageId, rowsForPackage] of claimsByPackage) {
    const row = pickBestQasClaim(packageId, rowsForPackage);
    selected.set(packageId, qasSourceClaimFromRow(packageId, row));

    const rowsByVersion = new Map<string, QasRow[]>();
    for (const versionedRow of rowsForPackage) {
      if (!versionedRow["ig-ver"]) continue;
      const list = rowsByVersion.get(versionedRow["ig-ver"]) || [];
      list.push(versionedRow);
      rowsByVersion.set(versionedRow["ig-ver"], list);
    }

    const versionClaims = new Map<string, QasSourceClaim>();
    for (const [version, versionRows] of rowsByVersion) {
      const claim = qasSourceClaimFromRow(packageId, pickBestQasClaim(packageId, versionRows, version));
      versionClaims.set(version.toLowerCase(), claim);
      all.push(claim);
    }
    selectedByVersion.set(packageId, versionClaims);
  }

  writeJson(cachePath(cacheDir, "catalog", "raw", "qas-source-claims.json"), all);
  return { bestByPackage: selected, bestByPackageVersion: selectedByVersion, all };
}

function qasSourceClaimFromRow(packageId: string, row: QasRow): QasSourceClaim {
  const parsedRepo = parseQasRepo(row.repo)!;
  return {
    packageId,
    version: row["ig-ver"],
    title: row.title || row.name,
    url: row.url?.replace(/\/+$/, ""),
    packageUrl: qasPackageUrl(parsedRepo.sourcePath),
    sourceRepo: parsedRepo.fullName,
    sourceBranch: parsedRepo.branch,
    sourcePath: parsedRepo.sourcePath,
    status: row.status,
    date: row.dateISO8601 || row.date || undefined,
  };
}

function qasSourceForVersion(
  qasClaims: QasSourceClaims,
  packageId: string,
  version: string,
): QasSourceClaim | undefined {
  return qasClaims.bestByPackageVersion.get(packageId)?.get(version.toLowerCase());
}

function qasPackageUrl(sourcePath: string | undefined): string | undefined {
  if (!sourcePath) return undefined;
  return `https://build.fhir.org/ig/${sourcePath.replace(/\/qa\.json$/, "")}/package.tgz`;
}

function pickBestQasClaim(packageId: string, rows: QasRow[], version?: string): QasRow {
  const packageTail = packageId.split(".").at(-1)?.toLowerCase() || packageId.toLowerCase();
  return [...rows].sort((a, b) => scoreQasClaim(b, packageTail, version) - scoreQasClaim(a, packageTail, version))[0];
}

function scoreQasClaim(row: QasRow, packageTail: string, version?: string): number {
  const parsed = parseQasRepo(row.repo)!;
  const repoName = parsed.fullName.split("/")[1].toLowerCase();
  const branch = parsed.branch.toLowerCase();
  const normalizedVersion = version?.toLowerCase();
  let score = 0;
  if (parsed.fullName.startsWith("HL7/")) score += 100;
  if (normalizedVersion && branch === normalizedVersion) score += 60;
  else if (normalizedVersion && branch.split(/[\/_-]+/).includes(normalizedVersion)) score += 40;
  if (parsed.branch === "main" || parsed.branch === "master") score += 20;
  if (repoName.includes(packageTail)) score += 10;
  if (row.status === "active") score += 5;
  score -= Math.min(row.errs || 0, 20);
  score -= Math.min(Math.floor((row.warnings || 0) / 50), 10);
  return score;
}

async function selectFeedSources(
  cacheDir: string,
  feedMask: string,
  feedLimit: number | "all",
): Promise<FeedSource[]> {
  const text = await fetchText(FEED_REGISTRY_URL);
  const registry = JSON.parse(text) as FeedRegistry;
  writeJson(cachePath(cacheDir, "catalog", "raw", "package-feeds.json"), registry);

  const byUrl = new Map<string, FeedSource>();
  for (const feed of registry.feeds || []) byUrl.set(feed.url, feed);

  let selected: FeedSource[] = [];
  if (feedMask === "all") {
    selected = registry.feeds || [];
  } else {
    const restriction = (registry["package-restrictions"] || []).find((item) => item.mask === feedMask);
    if (restriction) {
      selected = restriction.feeds.map((url) => byUrl.get(url) || { name: url, url });
    } else {
      const needle = feedMask.toLowerCase();
      selected = (registry.feeds || []).filter((feed) =>
        feed.name.toLowerCase().includes(needle) || feed.url.toLowerCase().includes(needle),
      );
    }
  }

  const deduped = [...new Map(selected.map((feed) => [feed.url.replace(/^http:\/\//, "https://"), feed])).values()];
  return limitItems(deduped, feedLimit);
}

function pageUrl(feedUrl: string, page: number): string | null {
  if (page === 1) return feedUrl;
  if (feedUrl.endsWith("/package-feed.xml")) {
    return feedUrl.replace(/\/package-feed\.xml$/, `/package-feed-${page}.xml`);
  }
  return null;
}

async function buildPublishedEntries(
  cacheDir: string,
  publishedLimit: number | "all",
  sinceMonths: number,
  feedPages: number,
  feedSources: FeedSource[],
  qasClaims: QasSourceClaims,
): Promise<SpecEntry[]> {
  const items: Array<{ feed: FeedSource; xml: string }> = [];
  for (const feed of feedSources) {
    for (let page = 1; page <= feedPages; page++) {
      const url = pageUrl(feed.url, page);
      if (!url) continue;
      try {
        const text = await fetchText(url);
        writeJson(cachePath(cacheDir, "catalog", "raw", `feed-${entriesSafeName(feed.name)}-${page}.json`), {
          name: feed.name,
          url,
          xml: text,
        });
        for (const xml of parseRssItems(text)) items.push({ feed: { ...feed, url }, xml });
      } catch (error: any) {
        if (page === 1) console.warn(`Skipping package feed ${feed.name}: ${error.message}`);
        else console.warn(`Skipping package feed page ${page} for ${feed.name}: ${error.message}`);
        break;
      }
    }
  }

  const since = new Date();
  since.setMonth(since.getMonth() - sinceMonths);

  const entries: SpecEntry[] = [];
  for (const item of items) {
    const title = xmlTag(item.xml, "title");
    const packageUrl = xmlTag(item.xml, "link");
    const kind = xmlTag(item.xml, "fhir:kind");
    const fhirVersion = xmlTag(item.xml, "fhir:version");
    const pubDate = xmlTag(item.xml, "pubDate");
    const description = xmlTag(item.xml, "description");
    if (!title || !packageUrl || kind !== "IG" || !pubDate) continue;

    const hashAt = title.lastIndexOf("#");
    if (hashAt <= 0) continue;
    const packageId = title.slice(0, hashAt);
    const version = title.slice(hashAt + 1);
    if (!packageId.startsWith("hl7.")) continue;

    const date = new Date(pubDate);
    if (Number.isNaN(date.getTime()) || date < since) continue;

    const source = qasSourceForVersion(qasClaims, packageId, version) || qasClaims.bestByPackage.get(packageId);
    entries.push({
      packageId,
      version,
      title: description || packageId,
      kind: "published",
      status: "published",
      current: false,
      fhirVersion,
      date: date.toISOString(),
      url: publicationUrlFromPackageUrl(packageUrl),
      packageUrl,
      sourceRepo: source?.sourceRepo,
      sourceBranch: source?.sourceBranch,
      sourcePath: source?.sourcePath,
      provenance: item.feed.url,
    });
  }

  return limitItems(entries, publishedLimit);
}

function entriesSafeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "feed";
}

function dedupeEntries(entries: SpecEntry[]): SpecEntry[] {
  const seen = new Map<string, SpecEntry>();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.packageId}:${entry.version}:${entry.url || ""}`;
    if (!seen.has(key)) seen.set(key, entry);
  }
  return [...seen.values()];
}

async function syncCatalog(
  cacheDir: string,
  qasLimit: number | "all",
  packageListLimit: number | "all",
  publishedLimit: number | "all",
  sinceMonths: number,
  feedPages: number,
  feedMask: string,
  feedLimit: number | "all",
): Promise<SpecCatalog> {
  ensureCache(cacheDir);
  const coreEntries = await buildCoreEntries(cacheDir);
  const qasEntries = await buildQasEntries(cacheDir, qasLimit);
  const qasClaims = await buildQasSourceClaims(cacheDir);
  const packageListResult = await buildPackageListEntries(cacheDir, qasClaims, packageListLimit);
  const feedSources = await selectFeedSources(cacheDir, feedMask, feedLimit);
  const publishedEntries = await buildPublishedEntries(
    cacheDir,
    publishedLimit,
    sinceMonths,
    feedPages,
    feedSources,
    qasClaims,
  );

  const catalog: SpecCatalog = {
    generatedAt: new Date().toISOString(),
    limits: { qasLimit, packageListLimit, publishedLimit, sinceMonths, feedPages, feedMask, feedLimit },
    sources: {
      corePackageList: CORE_PACKAGE_LIST_URL,
      packageLists: packageListResult.urls.join(", "),
      qas: QAS_URL,
      feedRegistry: FEED_REGISTRY_URL,
      packageFeeds: feedSources.map((feed) => feed.url).join(", "),
    },
    entries: dedupeEntries([...coreEntries, ...packageListResult.entries, ...qasEntries, ...publishedEntries]),
  };

  writeJson(cachePath(cacheDir, "catalog", "catalog.json"), catalog);
  return catalog;
}

function syncRepos(cacheDir: string, catalog: SpecCatalog, repoLimit: number | "all"): void {
  const repos = [...new Set(catalog.entries.map((entry) => entry.sourceRepo).filter(Boolean) as string[])];
  const selected = limitItems(repos, repoLimit);
  for (const repo of selected) {
    console.log(`Syncing ${repo}`);
    cloneOrUpdateRepo(cacheDir, repo);
  }
  console.log(`Synced ${selected.length} repo mirror(s).`);
}

function printHelp(): void {
  console.log(`
FHIR Spec Sync

Usage: bun run spec:sync [catalog|repos|all|gc] [options]

Commands:
  catalog              Refresh metadata only (default)
  repos                Update bare git mirrors for catalog entries
  all                  Refresh catalog, update repo mirrors, and GC expired trees
  gc                   Remove expired, unpinned materialized trees

Options:
  --cache <path>       Cache directory (default: .cache/fhir-spec-search)
  --qas-limit <n|all>  Number of build.fhir.org/ig/qas.json HL7 package claims (default: all)
  --package-list-limit <n|all>
                       Number of QAS-derived package-list URLs to inspect (default: all)
  --published-limit <n|all>
                       Number of recent HL7 package-feed IG entries (default: 20)
  --since-months <n>   Published IG window (default: 6)
  --feed-mask <mask>   Feed registry package mask/name/url selector (default: hl7.fhir.*)
  --feed-limit <n|all> Number of registry feeds to inspect (default: all)
  --feed-pages <n>     Package feed pages to inspect (default: 1)
  --repo-limit <n|all> Number of repo mirrors to update for repos/all (default: all)
  --no-gc              Skip expired tree cleanup after catalog/all
  --dry-run            For gc, print what would be removed
  --help               Show this help

Examples:
  bun run spec:sync catalog
  bun run spec:sync catalog --qas-limit 3 --published-limit 10
  bun run spec:sync all --repo-limit 4
  bun run spec:sync gc --dry-run
`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      cache: { type: "string", default: DEFAULT_CACHE_DIR },
      "qas-limit": { type: "string", default: "all" },
      "package-list-limit": { type: "string", default: "all" },
      "published-limit": { type: "string", default: "20" },
      "since-months": { type: "string", default: "6" },
      "feed-mask": { type: "string", default: "hl7.fhir.*" },
      "feed-limit": { type: "string", default: "all" },
      "feed-pages": { type: "string", default: "1" },
      "repo-limit": { type: "string", default: "all" },
      "no-gc": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printHelp();
    return;
  }

  const cacheDir = values.cache as string;
  const command = positionals[0] || "catalog";
  const qasLimit = parseLimit(values["qas-limit"] as string, Number.MAX_SAFE_INTEGER);
  const packageListLimit = parseLimit(values["package-list-limit"] as string, Number.MAX_SAFE_INTEGER);
  const publishedLimit = parseLimit(values["published-limit"] as string, 20);
  const sinceMonths = parseInt(values["since-months"] as string, 10);
  const feedMask = values["feed-mask"] as string;
  const feedLimit = parseLimit(values["feed-limit"] as string, Number.MAX_SAFE_INTEGER);
  const feedPages = parseInt(values["feed-pages"] as string, 10);
  const repoLimit = parseLimit(values["repo-limit"] as string, Number.MAX_SAFE_INTEGER);

  if (!Number.isFinite(sinceMonths) || sinceMonths < 1) throw new Error("--since-months must be positive");
  if (!Number.isFinite(feedPages) || feedPages < 1) throw new Error("--feed-pages must be positive");

  if (command === "catalog" || command === "all") {
    const catalog = await syncCatalog(
      cacheDir,
      qasLimit,
      packageListLimit,
      publishedLimit,
      sinceMonths,
      feedPages,
      feedMask,
      feedLimit,
    );
    console.log(`Wrote ${catalog.entries.length} catalog entr${catalog.entries.length === 1 ? "y" : "ies"}.`);
    console.log(`Catalog: ${cachePath(cacheDir, "catalog", "catalog.json")}`);
    if (command === "all") syncRepos(cacheDir, catalog, repoLimit);
  } else if (command === "repos") {
    syncRepos(cacheDir, loadCatalog(cacheDir), repoLimit);
  } else if (command !== "gc") {
    throw new Error(`Unknown command: ${command}`);
  }

  if ((command === "catalog" || command === "all" || command === "gc") && !values["no-gc"]) {
    const result = gcExpired(cacheDir, values["dry-run"] as boolean);
    const action = values["dry-run"] ? "Would remove" : "Removed";
    console.log(`${action} ${result.removed.length} expired materialized tree(s).`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
