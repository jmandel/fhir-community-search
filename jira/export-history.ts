// Refresh whole projects, including histories and transition samples.
import { collectionPath, initialize } from "../lib/collection";
import { stage, commitProjects } from "./ingest";
import { Database } from "bun:sqlite";
import { parseArgs } from "util";
import { existsSync } from "fs";

import { gzipSync } from "zlib";
import { cookieHeaderFromCdp } from "../lib/cdp-cookies";
import { isWafResponse } from "../lib/http";
import { FIELDS, transformIssue } from "./model";

const API = "https://jira.hl7.org/rest/api/2";
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "cookie-from-cdp": { type: "string" },
    output: { type: "string" },
    "fill-transitions": { type: "string" },
    projects: { type: "string", default: "FHIR,HTA,UP,PSS" },
    filters: { type: "string", default: "" },
    rate: { type: "string", default: "2" },
    "limit-pages": { type: "string", default: "0" },
  },
});
const FILL = values["fill-transitions"] as string | undefined;
const RATE = Number(values.rate);
const LIMIT_PAGES = Number(values["limit-pages"]);
const projects = (values.projects as string)
  .split(",")
  .map((p) => p.trim().toUpperCase())
  .filter(Boolean);
const OUT = (values.output as string | undefined) || collectionPath;
if (!projects.length || projects.some((p) => !/^[A-Z][A-Z0-9]*$/.test(p)))
  throw Error("Invalid projects");
if (!values["cookie-from-cdp"])
  throw Error("Pass --cookie-from-cdp http://localhost:9222");
if (LIMIT_PAGES)
  throw Error("Partial project imports cannot replace a collection");
initialize(OUT);
const filterIds = (values.filters as string)
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

// Held in memory only; never written or logged (names only).
const cookies = await cookieHeaderFromCdp(
  values["cookie-from-cdp"] as string,
  "https://jira.hl7.org"
);

let requests = 0,
  last = 0;
async function get(path: string, what: string): Promise<any> {
  for (let tries = 0; ; tries++) {
    const wait = last + 1000 / RATE - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    last = Date.now();
    requests++;
    const r = await fetch(`${API}${path}`, {
      headers: {
        Accept: "application/json",
        Cookie: cookies,
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
    });
    const contentType = r.headers.get("content-type") || "";
    if (r.status === 429 || r.status === 503) {
      const after =
        Number(r.headers.get("retry-after") ?? 0) || 10 * (tries + 1);
      if (tries >= 5) {
        console.error(`Stopped: ${what} answered ${r.status} six times`);
        process.exit(2);
      }
      console.log(`  ${r.status} on ${what}; waiting ${after} s`);
      await Bun.sleep(after * 1000);
      continue;
    }
    if (!/json/i.test(contentType) && r.status >= 500 && tries < 5) {
      // Gateway timeouts from Jira's front end are transient: wait and retry, don't treat them as signed out.
      console.log(
        `  ${r.status} (${
          contentType || "no content type"
        }) on ${what}; retrying in ${10 * (tries + 1)} s`
      );
      await r.text();
      await Bun.sleep(10_000 * (tries + 1));
      continue;
    }
    if (!/json/i.test(contentType)) {
      const text = await r.text();
      const waf = isWafResponse({
        status: r.status,
        contentType,
        retryAfter: null,
        text,
      });
      console.error(
        waf
          ? `\nStopped: a WAF human-verification page on ${what} (HTTP ${r.status}). No further requests.`
          : `\nStopped: ${what} answered ${
              contentType || "no content type"
            } (HTTP ${
              r.status
            }), not JSON: signed out or a login page. No further requests.`
      );
      process.exit(2);
    }
    if (
      r.status === 404 ||
      r.status === 403 ||
      r.status === 401 ||
      (r.status === 400 && what.startsWith("filter "))
    )
      return { __status: r.status, ...(await r.json().catch(() => ({}))) };
    if (!r.ok)
      throw new Error(
        `${what}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`
      );
    return r.json();
  }
}

const t0 = Date.now();
const me = await get("/myself", "/myself");
if (me.__status) {
  console.error(`Stopped: /myself answered ${me.__status}: not signed in`);
  process.exit(2);
}
console.log("signed in");

if (FILL) {
  // ---------- complete an existing export: one transitions sample per project and status ----------
  const db = new Database(FILL);
  db.run("PRAGMA busy_timeout = 5000");
  const have = new Set(
    (
      db.query("SELECT key FROM raw WHERE kind = 'transitions'").all() as any[]
    ).map((r) => (r.key as string).split("|").slice(0, 2).join("|"))
  );
  const picks = db
    .query(
      `SELECT substr(key, 1, instr(key, '-') - 1) AS project, json_extract(data, '$.status') AS status, key
    FROM (SELECT key, data, row_number() OVER (PARTITION BY substr(key, 1, instr(key, '-') - 1), json_extract(data, '$.status') ORDER BY json_extract(data, '$.updated_at') DESC, key) AS n FROM issues)
    WHERE n = 1 ORDER BY project, status`
    )
    .all() as { project: string; status: string; key: string }[];
  const todo = picks.filter((p) => !have.has(`${p.project}|${p.status}`));
  console.log(
    `${picks.length} project/status pairs, ${
      picks.length - todo.length
    } already sampled, fetching ${todo.length}`
  );
  const putRaw = db.prepare(
    "INSERT INTO raw (kind, key, url, fetched_at, body) VALUES (?, ?, ?, ?, ?)"
  );
  for (const p of todo) {
    const body = await get(
      `/issue/${p.key}/transitions?expand=transitions.fields`,
      `transitions of ${p.key}`
    );
    putRaw.run(
      "transitions",
      `${p.project}|${p.status}|${p.key}`,
      `/issue/${p.key}/transitions`,
      new Date().toISOString(),
      gzipSync(JSON.stringify(body))
    );
    console.log(
      `  ${p.project} ${p.status}: ${p.key}${
        body.__status
          ? ` (HTTP ${body.__status})`
          : `, ${(body.transitions ?? []).length} transitions`
      }`
    );
  }
  if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'projects'").get())
    db.run(
      `UPDATE projects SET transition_samples = (SELECT COUNT(*) FROM raw WHERE kind = 'transitions' AND key LIKE projects.project || '|%')`
    );
  db.close();
  console.log(
    `${requests} requests in ${Math.round((Date.now() - t0) / 1000)} s`
  );
  process.exit(0);
}

const db = new Database(OUT);
stage(db);
const putRaw = db.prepare(
  "INSERT INTO incoming_raw (kind, key, url, fetched_at, body) VALUES (?, ?, ?, ?, ?)"
);
const raw = (kind: string, key: string, url: string, body: any) =>
  putRaw.run(
    kind,
    key,
    url,
    new Date().toISOString(),
    gzipSync(JSON.stringify(body))
  );

// ---------- metadata ----------
const fieldList = await get("/field", "/field");
raw("meta", "/field", "/field", fieldList);
for (const p of ["/status", "/resolution", "/issuetype", "/priority"])
  raw("meta", p, p, await get(p, p));
for (const k of projects) {
  raw(
    "meta",
    `/project/${k}`,
    `/project/${k}`,
    await get(`/project/${k}`, `/project/${k}`)
  );
  raw(
    "meta",
    `/project/${k}/statuses`,
    `/project/${k}/statuses`,
    await get(`/project/${k}/statuses`, `/project/${k}/statuses`)
  );
}

// ---------- saved filters ----------
const filterJson: Record<string, string> = {};
for (const id of filterIds) {
  const f = await get(`/filter/${id}`, `filter ${id}`);
  raw("filter", id, `/filter/${id}`, f);
  if (f.__status) {
    console.log(`  filter ${id}: HTTP ${f.__status} (not visible)`);
    continue;
  }
  db.run("INSERT INTO incoming_filters VALUES (?, ?, ?, ?)", [
    id,
    f.name ?? null,
    f.owner?.name ?? null,
    f.jql ?? null,
  ]);
  if (f.jql) filterJson[id] = f.jql;
}
console.log(
  `${Object.keys(filterJson).length} of ${filterIds.length} saved filters`
);

// ---------- issues ----------
const putIssue = db.prepare(
  "INSERT OR REPLACE INTO incoming_issues (key, data) VALUES (?, ?)"
);
const sampleByStatus = new Map<string, string>();
let issues = 0,
  restrictedCount = 0,
  longChangelogs = 0,
  longComments = 0,
  withHistory = 0;
for (const project of projects) {
  let startAt = 0,
    pages = 0;
  const seen = new Set<string>();
  for (;;) {
    const params = new URLSearchParams({
      jql: `project=${project} ORDER BY key ASC`,
      startAt: String(startAt),
      maxResults: process.env.PAGE_SIZE ?? "100",
      fields: FIELDS,
      expand: "names,changelog",
    });
    const page = await get(
      `/search?${params}`,
      `${project} issues from ${startAt}`
    );
    if (
      page.__status ||
      !Array.isArray(page.issues) ||
      !Number.isInteger(page.total)
    )
      throw Error("Incomplete Jira search");
    const got: any[] = page.issues ?? [];
    for (const issue of got) {
      if (
        !issue.key?.startsWith(project + "-") ||
        !issue.fields ||
        seen.has(issue.key)
      )
        throw Error("Invalid or duplicate Jira key");
      seen.add(issue.key);
    }
    // Restricted issues: key only, stripped before the page is stored.
    const visible = got.filter((i) => {
      if (i.fields?.security == null) return true;
      db.run("INSERT OR IGNORE INTO incoming_restricted VALUES (?, ?)", [
        i.key,
        project,
      ]);
      restrictedCount++;
      return false;
    });
    raw("search", `${project}:${startAt}`, `/search?${params}`, {
      ...page,
      issues: visible,
    });
    for (const i of visible) {
      if ((i.changelog?.total ?? 0) > (i.changelog?.histories?.length ?? 0)) {
        const full = await get(
          `/issue/${i.key}?fields=none&expand=changelog`,
          `changelog of ${i.key}`
        );
        raw(
          "changelog",
          i.key,
          `/issue/${i.key}?fields=none&expand=changelog`,
          full
        );
        if (
          !full.changelog ||
          full.changelog.histories?.length < i.changelog.total
        )
          throw Error("Incomplete changelog");
        i.changelog = full.changelog;
        longChangelogs++;
      }
      const c = i.fields?.comment;
      if (c?.total > (c?.comments?.length ?? 0)) {
        const all: any[] = [];
        for (let s = 0; s < c.total; s += 100) {
          const pg = await get(
            `/issue/${i.key}/comment?startAt=${s}&maxResults=100&orderBy=created`,
            `comments of ${i.key}`
          );
          raw(
            "comments",
            `${i.key}:${s}`,
            `/issue/${i.key}/comment?startAt=${s}`,
            pg
          );
          all.push(...(pg.comments ?? []));
          if (!pg.comments?.length) break;
        }
        if (all.length < c.total) throw Error("Incomplete comments");
        i.fields.comment = { ...c, comments: all };
        longComments++;
      }
      const doc: any = transformIssue(i);
      const hs = (i.changelog?.histories ?? []).map((h: any) => ({
        id: h.id,
        created: h.created,
        author: h.author
          ? {
              name: h.author.displayName ?? h.author.name,
              username: h.author.name ?? h.author.key,
            }
          : null,
        items: (h.items ?? []).map((x: any) => ({
          field: x.field,
          fieldId: x.fieldId,
          from: x.from,
          fromString: x.fromString,
          to: x.to,
          toString: x.toString,
        })),
      }));
      if (hs.length) {
        doc.changelog = { histories: hs };
        withHistory++;
      }
      putIssue.run(i.key, JSON.stringify(doc));
      const st = `${project}|${i.fields?.status?.name}`;
      if (!sampleByStatus.has(st)) sampleByStatus.set(st, i.key);
      issues++;
    }
    pages++;
    startAt += got.length;
    if (startAt >= page.total) break;
    if (!got.length) throw Error("Truncated Jira project");
    if (pages % 20 === 0)
      console.log(
        `  ${project}: ${startAt} of ${page.total} (${Math.round(
          (Date.now() - t0) / 1000
        )} s, ${requests} requests)`
      );
  }
  console.log(`${project}: done (${Math.round((Date.now() - t0) / 1000)} s)`);
}

// ---------- workflow metadata: the transitions offered from each status (one issue per status) ----------
for (const [st, key] of sampleByStatus)
  raw(
    "transitions",
    `${st}|${key}`,
    `/issue/${key}/transitions`,
    await get(
      `/issue/${key}/transitions?expand=transitions.fields`,
      `transitions of ${key}`
    )
  );

commitProjects(db, projects);
db.close();
console.log(
  `\n${issues} issues (${withHistory} with a change history; ${longChangelogs} long changelogs and ${longComments} long comment threads fetched whole), excluded ${restrictedCount} restricted issues; ${requests} requests in ${Math.round(
    (Date.now() - t0) / 1000
  )} s`
);
