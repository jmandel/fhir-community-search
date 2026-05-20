/**
 * FHIR Spec Locate CLI
 *
 * Resolves FHIR core and IG version names to stable files on disk. The main
 * command materializes immutable source worktrees or package trees and prints
 * a path suitable for rg, git grep, or direct inspection.
 */

import { parseArgs } from "util";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import {
  DEFAULT_CACHE_DIR,
  SpecCatalog,
  SpecEntry,
  cachePath,
  cloneOrUpdateRepo,
  ensureCache,
  ensureDir,
  fetchBytes,
  gcExpired,
  limitItems,
  listLeases,
  loadCatalog,
  parseDuration,
  recordLease,
  repoMirrorPath,
  resolveCommit,
  resolvePackageId,
  run,
  runPassthrough,
  sanitizeSegment,
  withLock,
  withLockAsync,
} from "./lib";

type LocateMode = "auto" | "source" | "package";

interface LocatedPath {
  packageId: string;
  requestedVersion: string;
  resolvedVersion: string;
  mode: "source" | "package";
  resolution: string;
  path: string;
  repo?: string;
  branch?: string;
  commit?: string;
  packageUrl?: string;
  leaseHandle: string;
  leaseExpiresAt: string | null;
  pinned: boolean;
  provenance: string;
}

function sortedByDateDesc(entries: SpecEntry[]): SpecEntry[] {
  return [...entries].sort((a, b) => {
    const ad = a.date ? Date.parse(a.date) : 0;
    const bd = b.date ? Date.parse(b.date) : 0;
    return bd - ad;
  });
}

function selectEntry(catalog: SpecCatalog, specArg: string, versionArg = "current"): SpecEntry {
  const packageId = resolvePackageId(catalog, specArg);
  const version = versionArg.toLowerCase();
  const entries = catalog.entries.filter((entry) => entry.packageId === packageId);

  if (packageId === "hl7.fhir.core") {
    if (version === "latest") {
      const currentPublished = sortedByDateDesc(
        entries.filter((entry) => entry.version !== "current" && entry.current),
      )[0];
      if (currentPublished) return currentPublished;
    }

    const exact = entries.find((entry) => entry.version.toLowerCase() === version);
    if (exact) return exact;

    const aliasMatches = entries.filter((entry) =>
      (entry.aliases || []).some((alias) => alias.toLowerCase() === version),
    );
    if (aliasMatches.length > 0) return sortedByDateDesc(aliasMatches)[0];
  } else {
    if (version === "current" || version === "ci") {
      const qas = sortedByDateDesc(entries.filter((entry) => entry.kind === "qas"))[0];
      if (qas) return qas;
    }

    if (version === "latest") {
      const published = entries.filter((entry) => entry.kind === "published");
      const latest = sortedByDateDesc(published.filter((entry) => entry.current))[0] || sortedByDateDesc(published)[0];
      if (latest) return latest;
    }

    const exact = sortedByDateDesc(
      entries.filter((entry) => entry.version.toLowerCase() === version),
    )[0];
    if (exact) return exact;
  }

  const known = entries
    .map((entry) => [entry.version, ...(entry.aliases || [])])
    .flat()
    .filter(Boolean);
  throw new Error(`No version "${versionArg}" for ${packageId}. Known names: ${[...new Set(known)].slice(0, 30).join(", ")}`);
}

function canUseSource(entry: SpecEntry): boolean {
  return Boolean(entry.sourceRepo && entry.sourceBranch);
}

function resolutionKind(entry: SpecEntry, commit?: string): string {
  if (entry.kind === "qas" || entry.version === "current") return commit ? "branch-head" : "source branch";
  if (entry.date && entry.sourceRepo) return commit ? "date-matched commit" : "date-matched source";
  if (entry.sourceRepo) return commit ? "source commit" : "source";
  return "package";
}

function leaseExpiry(ttlMs: number | null, pinned: boolean): string | null {
  if (pinned || ttlMs === null) return null;
  return new Date(Date.now() + ttlMs).toISOString();
}

function prepareMirror(cacheDir: string, repo: string, offline: boolean): string {
  const mirror = repoMirrorPath(cacheDir, repo);
  if (offline) {
    if (!existsSync(mirror)) throw new Error(`Repo mirror is missing in offline mode: ${mirror}`);
    return mirror;
  }
  return cloneOrUpdateRepo(cacheDir, repo, false);
}

function materializeSource(
  cacheDir: string,
  entry: SpecEntry,
  requestedVersion: string,
  ttlMs: number | null,
  pinned: boolean,
  offline: boolean,
): LocatedPath {
  if (!entry.sourceRepo || !entry.sourceBranch) {
    throw new Error(`${entry.packageId}#${entry.version} has no known source repo`);
  }

  const mirror = prepareMirror(cacheDir, entry.sourceRepo, offline);
  if (entry.kind === "qas" || entry.version === "current") {
    console.error(`Resolving branch head: ${entry.sourceBranch}`);
  } else if (entry.date) {
    console.error(`Resolving commit before publication date: ${entry.date}`);
  } else {
    console.error(`Resolving source commit from branch: ${entry.sourceBranch}`);
  }
  const commit = resolveCommit(
    mirror,
    entry.sourceBranch,
    entry.kind === "qas" || entry.version === "current" ? undefined : entry.date,
  );
  const shortCommit = commit.slice(0, 12);
  const treePath = cachePath(
    cacheDir,
    "trees",
    "source",
    sanitizeSegment(entry.packageId),
    `${sanitizeSegment(entry.version)}-${shortCommit}`,
  );
  const handle = `source:${entry.packageId}:${entry.version}:${commit}`;

  if (!existsSync(treePath)) {
    withLock(cacheDir, handle, () => {
      if (existsSync(treePath)) return;
      ensureDir(dirname(treePath));
      console.error(`Materializing source worktree: ${treePath}`);
      run("git", ["--git-dir", mirror, "worktree", "add", "--detach", treePath, commit]);
    });
  } else {
    console.error(`Using existing source worktree: ${treePath}`);
  }

  const expiresAt = leaseExpiry(ttlMs, pinned);
  recordLease(cacheDir, {
    handle,
    path: treePath,
    mode: "source",
    packageId: entry.packageId,
    version: entry.version,
    commit,
    repoMirror: mirror,
    expiresAt,
    pinned,
    resolution: resolutionKind(entry, commit),
  });

  return {
    packageId: entry.packageId,
    requestedVersion,
    resolvedVersion: entry.version,
    mode: "source",
    resolution: resolutionKind(entry, commit),
    path: treePath,
    repo: entry.sourceRepo,
    branch: entry.sourceBranch,
    commit,
    leaseHandle: handle,
    leaseExpiresAt: expiresAt,
    pinned,
    provenance: entry.provenance,
  };
}

async function materializePackage(
  cacheDir: string,
  entry: SpecEntry,
  requestedVersion: string,
  ttlMs: number | null,
  pinned: boolean,
  offline: boolean,
): Promise<LocatedPath> {
  if (!entry.packageUrl) {
    throw new Error(`${entry.packageId}#${entry.version} has no package URL`);
  }

  const packageRoot = cachePath(cacheDir, "packages", sanitizeSegment(entry.packageId), sanitizeSegment(entry.version));
  const tgzPath = join(packageRoot, "package.tgz");
  const treeRoot = cachePath(cacheDir, "trees", "package", sanitizeSegment(entry.packageId), sanitizeSegment(entry.version));
  const handle = `package:${entry.packageId}:${entry.version}:${entry.packageUrl}`;

  if (!existsSync(treeRoot)) {
    await withLockAsync(cacheDir, handle, async () => {
      if (existsSync(treeRoot)) return;
      ensureDir(packageRoot);
      if (!existsSync(tgzPath)) {
        if (offline) {
          throw new Error(`Package archive is missing in offline mode: ${tgzPath}`);
        }
        console.error(`Downloading package: ${entry.packageUrl}`);
        const bytes = await fetchBytes(entry.packageUrl!);
        writeFileSync(tgzPath, bytes);
      } else {
        console.error(`Using cached package archive: ${tgzPath}`);
      }

      const tmp = `${treeRoot}.${process.pid}.tmp`;
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      console.error(`Extracting package to: ${treeRoot}`);
      run("tar", ["-xzf", tgzPath, "-C", tmp]);
      ensureDir(dirname(treeRoot));
      rmSync(treeRoot, { recursive: true, force: true });
      renameSync(tmp, treeRoot);
    });
  } else {
    console.error(`Using existing package tree: ${treeRoot}`);
  }

  const contentPath = existsSync(join(treeRoot, "package")) ? join(treeRoot, "package") : treeRoot;
  const expiresAt = leaseExpiry(ttlMs, pinned);
  recordLease(cacheDir, {
    handle,
    path: treeRoot,
    mode: "package",
    packageId: entry.packageId,
    version: entry.version,
    expiresAt,
    pinned,
    resolution: "package",
  });

  return {
    packageId: entry.packageId,
    requestedVersion,
    resolvedVersion: entry.version,
    mode: "package",
    resolution: "package",
    path: contentPath,
    packageUrl: entry.packageUrl,
    leaseHandle: handle,
    leaseExpiresAt: expiresAt,
    pinned,
    provenance: entry.provenance,
  };
}

async function locate(
  catalog: SpecCatalog,
  cacheDir: string,
  specArg: string,
  versionArg: string,
  mode: LocateMode,
  ttlMs: number | null,
  pinned: boolean,
  offline: boolean,
): Promise<LocatedPath> {
  ensureCache(cacheDir);
  const entry = selectEntry(catalog, specArg, versionArg);

  if ((mode === "auto" || mode === "source") && canUseSource(entry)) {
    return materializeSource(cacheDir, entry, versionArg, ttlMs, pinned, offline);
  }

  if (mode === "source") {
    throw new Error(`${entry.packageId}#${entry.version} cannot be located as source; no source repo is known`);
  }

  return materializePackage(cacheDir, entry, versionArg, ttlMs, pinned, offline);
}

function printLocated(result: LocatedPath, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Package: ${result.packageId}#${result.resolvedVersion}`);
  console.log(`Requested: ${result.requestedVersion}`);
  console.log(`Mode: ${result.mode}`);
  console.log(`Resolution: ${result.resolution}`);
  if (result.repo) console.log(`Repo: https://github.com/${result.repo}`);
  if (result.branch) console.log(`Branch: ${result.branch}`);
  if (result.commit) console.log(`Commit: ${result.commit}`);
  if (result.packageUrl) console.log(`Package URL: ${result.packageUrl}`);
  console.log(`Path: ${result.path}`);
  console.log(`Lease: ${result.pinned ? "pinned" : result.leaseExpiresAt ? `expires ${result.leaseExpiresAt}` : "none"}`);
  console.log("");
  console.log("Use:");
  console.log(`  rg "your text" ${result.path}`);
  if (result.mode === "source") console.log(`  git -C ${result.path} grep "your text"`);
}

function printResolve(catalog: SpecCatalog, specArg: string, versionArg: string, json: boolean): void {
  const entry = selectEntry(catalog, specArg, versionArg);
  if (json) {
    console.log(JSON.stringify(entry, null, 2));
    return;
  }

  console.log(`Package: ${entry.packageId}#${entry.version}`);
  console.log(`Kind: ${entry.kind}`);
  console.log(`Resolution: ${resolutionKind(entry)}`);
  if (entry.title) console.log(`Title: ${entry.title}`);
  if (entry.date) console.log(`Date: ${entry.date}`);
  if (entry.url) console.log(`URL: ${entry.url}`);
  if (entry.packageUrl) console.log(`Package URL: ${entry.packageUrl}`);
  if (entry.sourceRepo) console.log(`Repo: https://github.com/${entry.sourceRepo}`);
  if (entry.sourceBranch) console.log(`Branch: ${entry.sourceBranch}`);
  console.log(`Provenance: ${entry.provenance}`);
}

function printList(catalog: SpecCatalog, specArg: string | undefined, json: boolean, limit: number): void {
  const entries = specArg
    ? catalog.entries.filter((entry) => entry.packageId === resolvePackageId(catalog, specArg))
    : catalog.entries;

  if (json) {
    console.log(JSON.stringify(limitItems(entries, limit), null, 2));
    return;
  }

  if (!specArg) {
    const packages = new Map<string, SpecEntry[]>();
    for (const entry of entries) {
      const list = packages.get(entry.packageId) || [];
      list.push(entry);
      packages.set(entry.packageId, list);
    }
    for (const [packageId, packageEntries] of [...packages.entries()].sort()) {
      const latest = sortedByDateDesc(packageEntries)[0];
      console.log(`${packageId} (${packageEntries.length} entr${packageEntries.length === 1 ? "y" : "ies"})${latest?.title ? ` - ${latest.title}` : ""}`);
    }
    return;
  }

  for (const entry of limitItems(sortedByDateDesc(entries), limit)) {
    const aliases = entry.aliases?.length ? ` [${entry.aliases.join(", ")}]` : "";
    const date = entry.date ? ` ${entry.date.slice(0, 10)}` : "";
    const source = entry.sourceRepo ? ` source:${entry.sourceRepo}/${entry.sourceBranch}` : entry.packageUrl ? " package" : "";
    console.log(`${entry.version}${aliases} ${entry.kind}${date}${source}`);
  }
}

function printLeases(cacheDir: string, json: boolean): void {
  const leases = listLeases(cacheDir);
  if (json) {
    console.log(JSON.stringify(leases, null, 2));
    return;
  }
  for (const lease of leases) {
    console.log(`${lease.handle}`);
    console.log(`  Path: ${lease.path}`);
    console.log(`  Lease: ${lease.pinned ? "pinned" : lease.expiresAt ? `expires ${lease.expiresAt}` : "none"}`);
  }
  console.log(`\n--- ${leases.length} lease(s) ---`);
}

function printHelp(): void {
  console.log(`
FHIR Spec Locate

Usage:
  bun run spec:locate <spec> [version] [options]
  bun run spec:locate resolve <spec> [version]
  bun run spec:locate list [spec]
  bun run spec:locate gc [--dry-run]
  bun run spec:locate grep <spec> [version] <query>

Commands:
  <spec> [version]     Materialize and print a stable local path (default command)
  resolve              Show how a spec/version resolves without materializing files
  list                 List known packages or versions
  leases               List materialized tree leases
  gc                   Remove expired, unpinned materialized trees
  grep                 Convenience wrapper around rg after locate

Options:
  --cache <path>       Cache directory (default: .cache/fhir-spec-search)
  --mode <mode>        auto, source, or package (default: auto; prefers source/git when known)
  --lease <duration>   Lease duration for materialized trees (default: 7d; use none to disable expiry)
  --pin                Never expire this materialized tree
  --offline            Do not fetch/update repos or packages
  --limit <n>          Limit list output (default: 50)
  --json               JSON output
  --dry-run            For gc, print what would be removed
  --help               Show this help

Examples:
  bun run spec:locate core r4
  bun run spec:locate hl7.fhir.us.core current
  bun run spec:locate resolve core r6
  bun run spec:locate list hl7.fhir.core
  bun run spec:locate grep core r4 "Bundle.entry"

Use plain locate for history questions. Use --mode package only when you
specifically need generated published package artifacts.
`);
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const { values, positionals } = parseArgs({
    args,
    options: {
      cache: { type: "string", default: DEFAULT_CACHE_DIR },
      mode: { type: "string", default: "auto" },
      lease: { type: "string", default: "7d" },
      pin: { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      limit: { type: "string", default: "50" },
      json: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (values.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const cacheDir = values.cache as string;
  const commandNames = new Set(["resolve", "locate", "list", "leases", "gc", "grep"]);
  const first = positionals[0];
  const command = commandNames.has(first) ? first : "locate";
  const commandArgs = command === "locate" && first !== "locate" ? positionals : positionals.slice(1);
  const json = values.json as boolean;

  if (command === "gc") {
    const result = gcExpired(cacheDir, values["dry-run"] as boolean);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const action = values["dry-run"] ? "Would remove" : "Removed";
      for (const lease of result.removed) console.log(`${action}: ${lease.path}`);
      console.log(`${action} ${result.removed.length} expired materialized tree(s).`);
    }
    return;
  }

  if (command === "leases") {
    printLeases(cacheDir, json);
    return;
  }

  const catalog = loadCatalog(cacheDir);

  if (command === "list") {
    printList(catalog, commandArgs[0], json, parseInt(values.limit as string, 10));
    return;
  }

  if (command === "resolve") {
    if (!commandArgs[0]) throw new Error("Usage: resolve <spec> [version]");
    printResolve(catalog, commandArgs[0], commandArgs[1] || "current", json);
    return;
  }

  if (command === "locate") {
    if (!commandArgs[0]) throw new Error("Usage: <spec> [version]");
    const mode = values.mode as LocateMode;
    if (!["auto", "source", "package"].includes(mode)) throw new Error("--mode must be auto, source, or package");
    const ttlMs = parseDuration(values.lease as string, 7 * 24 * 60 * 60 * 1000);
    const result = await locate(
      catalog,
      cacheDir,
      commandArgs[0],
      commandArgs[1] || "current",
      mode,
      ttlMs,
      values.pin as boolean,
      values.offline as boolean,
    );
    printLocated(result, json);
    return;
  }

  if (command === "grep") {
    if (commandArgs.length < 2) throw new Error("Usage: grep <spec> [version] <query>");
    const spec = commandArgs[0];
    const query = commandArgs.length === 2 ? commandArgs[1] : commandArgs.slice(2).join(" ");
    const version = commandArgs.length === 2 ? "current" : commandArgs[1];
    const result = await locate(
      catalog,
      cacheDir,
      spec,
      version,
      values.mode as LocateMode,
      parseDuration(values.lease as string, 7 * 24 * 60 * 60 * 1000),
      values.pin as boolean,
      values.offline as boolean,
    );
    const status = runPassthrough("rg", ["-n", query, result.path]);
    process.exit(status);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
