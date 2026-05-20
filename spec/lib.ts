import { spawnSync } from "child_process";
import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";

export const DEFAULT_CACHE_DIR =
  process.env.FHIR_SPEC_CACHE || join(process.cwd(), ".cache", "fhir-spec-search");

const LOCK_RETRY_MS = 500;
const LOCK_TIMEOUT_MS = 30 * 60 * 1000;
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

export interface SpecEntry {
  packageId: string;
  version: string;
  aliases?: string[];
  title?: string;
  canonical?: string;
  kind: "core" | "published" | "qas";
  status?: string;
  sequence?: string;
  current?: boolean;
  fhirVersion?: string;
  date?: string;
  url?: string;
  packageUrl?: string;
  sourceRepo?: string;
  sourceBranch?: string;
  sourcePath?: string;
  provenance: string;
}

export interface SpecCatalog {
  generatedAt: string;
  limits: {
    qasLimit: number | "all";
    packageListLimit: number | "all";
    publishedLimit: number | "all";
    sinceMonths: number;
    feedPages: number;
    feedMask: string;
    feedLimit: number | "all";
  };
  sources: Record<string, string>;
  entries: SpecEntry[];
}

export interface LeaseRecord {
  handle: string;
  path: string;
  mode: "source" | "package" | "site";
  packageId: string;
  version: string;
  commit?: string;
  repoMirror?: string;
  createdAt: string;
  lastAccessed: string;
  expiresAt: string | null;
  pinned: boolean;
  resolution: string;
}

export function cachePath(cacheDir = DEFAULT_CACHE_DIR, ...parts: string[]): string {
  return join(cacheDir, ...parts);
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function ensureCache(cacheDir = DEFAULT_CACHE_DIR): void {
  for (const dir of [
    "catalog/raw",
    "repos/github.com",
    "trees/source",
    "trees/package",
    "trees/site",
    "leases",
    "locks",
  ]) {
    ensureDir(cachePath(cacheDir, dir));
  }
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf-8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export function loadCatalog(cacheDir = DEFAULT_CACHE_DIR): SpecCatalog {
  const path = cachePath(cacheDir, "catalog", "catalog.json");
  if (!existsSync(path)) {
    throw new Error(`No spec catalog found at ${path}. Run: bun run spec:sync catalog`);
  }
  return readJson<SpecCatalog>(path);
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "fhir-community-search/spec-sync",
      "Accept": "application/json, application/xml, text/xml, text/plain, */*",
    },
  });
  if (!response.ok) {
    throw new Error(`Fetch failed ${response.status} ${response.statusText}: ${url}`);
  }
  return response.text();
}

export async function fetchBytes(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "User-Agent": "fhir-community-search/spec-locate" },
  });
  if (!response.ok) {
    throw new Error(`Fetch failed ${response.status} ${response.statusText}: ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export function run(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const rendered = [command, ...args].join(" ");
    const stderr = (result.stderr || "").trim();
    const stdout = (result.stdout || "").trim();
    throw new Error(`Command failed: ${rendered}\n${stderr || stdout}`);
  }
  return (result.stdout || "").trim();
}

export function runPassthrough(command: string, args: string[], cwd?: string): number {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    stdio: "inherit",
  });
  return result.status ?? 1;
}

export function runWithProgress(command: string, args: string[], cwd?: string): void {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (result.status !== 0) {
    throw new Error(`Command failed: ${[command, ...args].join(" ")}`);
  }
}

export function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}

export function stableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function parseDuration(value: string | undefined, fallbackMs: number): number | null {
  if (!value) return fallbackMs;
  if (value === "none" || value === "0") return null;
  const match = value.match(/^(\d+)(m|h|d)?$/i);
  if (!match) throw new Error(`Invalid duration: ${value}. Use values like 30m, 24h, 7d, or none.`);
  const amount = parseInt(match[1], 10);
  const unit = (match[2] || "h").toLowerCase();
  if (unit === "m") return amount * 60 * 1000;
  if (unit === "h") return amount * 60 * 60 * 1000;
  if (unit === "d") return amount * 24 * 60 * 60 * 1000;
  return fallbackMs;
}

export function parseLimit(value: string | undefined, fallback: number): number | "all" {
  if (!value) return fallback;
  if (value === "all" || value === "full") return "all";
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid limit: ${value}`);
  }
  return parsed;
}

export function limitItems<T>(items: T[], limit: number | "all"): T[] {
  return limit === "all" ? items : items.slice(0, limit);
}

export function parseQasRepo(repoPath: string | undefined): {
  fullName: string;
  branch: string;
  sourcePath: string;
} | null {
  if (!repoPath) return null;
  const match = repoPath.match(/^([^/]+)\/([^/]+)\/branches\/(.+)\/qa\.json$/);
  if (!match) return null;
  return {
    fullName: `${match[1]}/${match[2]}`,
    branch: match[3],
    sourcePath: repoPath,
  };
}

export function normalizeSpecId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (["core", "fhir", "fhir-core", "hl7.fhir"].includes(normalized)) return "hl7.fhir.core";
  return normalized;
}

export function resolvePackageId(catalog: SpecCatalog, spec: string): string {
  const normalized = normalizeSpecId(spec);
  const match = catalog.entries.find((entry) => entry.packageId.toLowerCase() === normalized);
  if (match) return match.packageId;
  throw new Error(`Unknown spec "${spec}". Run: bun run spec:list`);
}

export function repoMirrorPath(cacheDir: string, fullName: string): string {
  const [owner, repo] = fullName.split("/");
  return cachePath(cacheDir, "repos", "github.com", sanitizeSegment(owner), `${sanitizeSegment(repo)}.git`);
}

export function repoMirrorLockKey(mirror: string): string {
  return `repo-mirror:${mirror}`;
}

export function withRepoMirrorLock<T>(cacheDir: string, mirror: string, fn: () => T): T {
  return withLock(cacheDir, repoMirrorLockKey(mirror), fn);
}

function cloneOrUpdateRepoUnlocked(cacheDir: string, fullName: string, quiet = true): string {
  ensureCache(cacheDir);
  const mirror = repoMirrorPath(cacheDir, fullName);
  if (existsSync(mirror)) {
    if (!quiet) console.error(`Updating repo mirror: https://github.com/${fullName}`);
    if (quiet) run("git", ["--git-dir", mirror, "remote", "update", "--prune"]);
    else runWithProgress("git", ["--git-dir", mirror, "fetch", "--all", "--prune", "--progress"]);
    return mirror;
  }

  ensureDir(dirname(mirror));
  if (!quiet) console.error(`Cloning repo mirror: https://github.com/${fullName}`);
  if (quiet) run("git", ["clone", "--mirror", `https://github.com/${fullName}.git`, mirror]);
  else runWithProgress("git", ["clone", "--mirror", "--progress", `https://github.com/${fullName}.git`, mirror]);
  return mirror;
}

// Git worktrees share metadata in their bare mirror, so source materialization
// must serialize all clone/fetch/resolve/worktree operations per mirror.
export function withPreparedRepoMirror<T>(
  cacheDir: string,
  fullName: string,
  quiet: boolean,
  offline: boolean,
  fn: (mirror: string) => T,
): T {
  const mirror = repoMirrorPath(cacheDir, fullName);
  return withRepoMirrorLock(cacheDir, mirror, () => {
    if (offline) {
      if (!existsSync(mirror)) throw new Error(`Repo mirror is missing in offline mode: ${mirror}`);
      return fn(mirror);
    }
    return fn(cloneOrUpdateRepoUnlocked(cacheDir, fullName, quiet));
  });
}

export function cloneOrUpdateRepo(cacheDir: string, fullName: string, quiet = true): string {
  return withPreparedRepoMirror(cacheDir, fullName, quiet, false, (mirror) => mirror);
}

export function branchRef(mirror: string, branch: string): string {
  const ref = `refs/heads/${branch}`;
  try {
    run("git", ["--git-dir", mirror, "rev-parse", "--verify", ref]);
    return ref;
  } catch {
    const heads = run("git", ["--git-dir", mirror, "for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    const available = heads.split("\n").filter(Boolean);
    throw new Error(`Branch "${branch}" not found in ${mirror}. Available branches include: ${available.slice(0, 20).join(", ")}`);
  }
}

export function resolveCommit(mirror: string, branch: string, date?: string): string {
  const ref = branchRef(mirror, branch);
  if (date) {
    const before = date.length <= 10 ? `${date}T23:59:59Z` : date;
    const commit = run("git", ["--git-dir", mirror, "rev-list", "-1", `--before=${before}`, ref]);
    if (!commit) {
      throw new Error(`No commit found in ${ref} before ${before}`);
    }
    return commit;
  }
  return run("git", ["--git-dir", mirror, "rev-parse", ref]);
}

export function withLock<T>(cacheDir: string, key: string, fn: () => T): T {
  ensureDir(cachePath(cacheDir, "locks"));
  const lockPath = cachePath(cacheDir, "locks", `${stableHash(key)}.lock`);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockPath);
      try {
        return fn();
      } finally {
        rmSync(lockPath, { recursive: true, force: true });
      }
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      removeStaleLock(lockPath);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  throw new Error(`Timed out waiting for lock: ${key}`);
}

export async function withLockAsync<T>(cacheDir: string, key: string, fn: () => Promise<T>): Promise<T> {
  ensureDir(cachePath(cacheDir, "locks"));
  const lockPath = cachePath(cacheDir, "locks", `${stableHash(key)}.lock`);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockPath);
      try {
        return await fn();
      } finally {
        rmSync(lockPath, { recursive: true, force: true });
      }
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      removeStaleLock(lockPath);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  throw new Error(`Timed out waiting for lock: ${key}`);
}

function removeStaleLock(lockPath: string): void {
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs > LOCK_STALE_MS) rmSync(lockPath, { recursive: true, force: true });
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export function recordLease(cacheDir: string, lease: Omit<LeaseRecord, "createdAt" | "lastAccessed">): LeaseRecord {
  ensureDir(cachePath(cacheDir, "leases"));
  const path = cachePath(cacheDir, "leases", `${stableHash(lease.handle)}.json`);
  const now = new Date().toISOString();
  const previous = existsSync(path) ? readJson<LeaseRecord>(path) : null;
  const record: LeaseRecord = {
    ...lease,
    createdAt: previous?.createdAt || now,
    lastAccessed: now,
  };
  writeJson(path, record);
  return record;
}

export function listLeases(cacheDir: string): LeaseRecord[] {
  const dir = cachePath(cacheDir, "leases");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<LeaseRecord>(join(dir, name)));
}

export function removeLease(cacheDir: string, handle: string): void {
  rmSync(cachePath(cacheDir, "leases", `${stableHash(handle)}.json`), { force: true });
}

function readLease(cacheDir: string, handle: string): LeaseRecord | null {
  const path = cachePath(cacheDir, "leases", `${stableHash(handle)}.json`);
  return existsSync(path) ? readJson<LeaseRecord>(path) : null;
}

function leaseIsExpired(lease: LeaseRecord, now: number): boolean {
  return lease.expiresAt !== null && Date.parse(lease.expiresAt) < now;
}

export function directorySize(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of readdirSync(path)) {
    total += directorySize(join(path, name));
  }
  return total;
}

export function gcExpired(cacheDir: string, dryRun: boolean): { removed: LeaseRecord[]; kept: LeaseRecord[] } {
  const now = Date.now();
  const removed: LeaseRecord[] = [];
  const kept: LeaseRecord[] = [];

  for (const listedLease of listLeases(cacheDir)) {
    const lockKey =
      listedLease.mode === "source" && listedLease.repoMirror
        ? repoMirrorLockKey(listedLease.repoMirror)
        : listedLease.handle;

    const decision = withLock(cacheDir, lockKey, () => {
      const lease = readLease(cacheDir, listedLease.handle);
      if (!lease) return { action: "gone" as const };

      if (lease.pinned || !leaseIsExpired(lease, now)) {
        return { action: "kept" as const, lease };
      }

      if (!dryRun) {
        if (lease.mode === "source" && lease.repoMirror && existsSync(lease.path)) {
          try {
            run("git", ["--git-dir", lease.repoMirror, "worktree", "remove", "--force", lease.path]);
          } catch {
            rmSync(lease.path, { recursive: true, force: true });
          }
        } else {
          rmSync(lease.path, { recursive: true, force: true });
        }
        removeLease(cacheDir, lease.handle);
      }

      return { action: "removed" as const, lease };
    });

    if (decision.action === "kept") kept.push(decision.lease);
    if (decision.action === "removed") removed.push(decision.lease);
  }

  return { removed, kept };
}

export function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function xmlTag(xml: string, tag: string): string | undefined {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i"));
  return match ? decodeXml(match[1].trim()) : undefined;
}

export function parseRssItems(xml: string): string[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((match) => match[1]);
}
