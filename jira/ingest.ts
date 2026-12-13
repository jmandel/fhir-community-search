import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { rebuildIssueFts, createIndexes } from "./model";

// Connection-local staging keeps partial responses invisible to readers.
// No writer lock is held across network requests.
export function stage(db: Database) {
  db.exec("pragma busy_timeout=30000");
  for (const name of ["issues", "raw", "filters", "restricted"]) {
    db.exec(
      `create temp table incoming_${name} as select * from main.${name} where 0`
    );
  }
  db.exec("create unique index temp.incoming_keys on incoming_issues(key)");
}
export function commitProjects(db: Database, take: string[]) {
  // Raw rows that belong to one project, by kind and key shape (as export-history.ts writes them).
  const projectRaw = `((kind = 'search' AND key LIKE $p || ':%') OR (kind IN ('changelog', 'comments') AND key LIKE $p || '-%')
  OR (kind = 'transitions' AND key LIKE $p || '|%') OR (kind = 'meta' AND (key = '/project/' || $p OR key LIKE '/project/' || $p || '/%')))`;

  for (const p of take)
    if (
      !/^[A-Z][A-Z0-9]*$/.test(p) ||
      !db.query("select 1 from incoming_issues where key like ?").get(p + "-%")
    )
      throw Error("Empty or invalid Jira project");
  db.transaction(() => {
    for (const p of take) {
      const $p = p;
      db.query("DELETE FROM issues WHERE key LIKE $p || '-%'").run({ $p });
      db.query("DELETE FROM restricted WHERE project = $p").run({ $p });
      db.query(`DELETE FROM raw WHERE ${projectRaw}`).run({ $p });
      db.query(
        "INSERT INTO issues SELECT key, data FROM incoming_issues WHERE key LIKE $p || '-%'"
      ).run({ $p });
      db.query(
        "INSERT INTO restricted SELECT key, project FROM incoming_restricted WHERE project = $p"
      ).run({ $p });
      db.query(
        `INSERT INTO raw (kind, key, url, fetched_at, body) SELECT kind, key, url, fetched_at, body FROM incoming_raw WHERE ${projectRaw} ORDER BY id`
      ).run({ $p });
      db.query(
        "INSERT OR REPLACE INTO projects (project, source) VALUES ($p, $s)"
      ).run({ $p, $s: `jira/export-history.ts` });
    }
    // Site-wide metadata and saved filters: keep the newest copy of each.
    for (const row of db
      .query(
        `SELECT kind, key, url, fetched_at, body FROM incoming_raw WHERE kind = 'filter' OR (kind = 'meta' AND key NOT LIKE '/project/%')`
      )
      .all() as any[]) {
      const cur = db
        .query("SELECT id, fetched_at FROM raw WHERE kind = ? AND key = ?")
        .get(row.kind, row.key) as any;
      if (cur && cur.fetched_at >= row.fetched_at) continue;
      if (cur) db.run("DELETE FROM raw WHERE id = ?", [cur.id]);
      db.run(
        "INSERT INTO raw (kind, key, url, fetched_at, body) VALUES (?, ?, ?, ?, ?)",
        [row.kind, row.key, row.url, row.fetched_at, row.body]
      );
    }
    db.run("INSERT OR REPLACE INTO filters SELECT * FROM incoming_filters");
    refresh(db);
    rebuildIssueFts(db);
    createIndexes(db);
  })();
}
function refresh(db: Database) {
  // field_index over every issue now in the output, counted as export-history.ts counts: a field with a
  // non-empty value in the search answer.
  const fieldNames = new Map<string, string>();
  const fieldRow = db
    .query("SELECT body FROM raw WHERE kind = 'meta' AND key = '/field'")
    .get() as any;
  if (fieldRow)
    for (const f of JSON.parse(gunzipSync(fieldRow.body).toString()))
      fieldNames.set(f.id, f.name);
  const counts = new Map<string, number>();
  for (const row of db
    .query("SELECT body FROM raw WHERE kind = 'search'")
    .iterate() as Iterable<any>) {
    for (const i of JSON.parse(gunzipSync(row.body).toString()).issues ?? [])
      for (const [fid, v] of Object.entries(i.fields ?? {}))
        if (v != null && v !== "" && !(Array.isArray(v) && !v.length))
          counts.set(fid, (counts.get(fid) ?? 0) + 1);
  }
  db.transaction(() => {
    db.run("DELETE FROM field_index");
    for (const [fid, n] of counts)
      db.run("INSERT INTO field_index VALUES (?, ?, ?)", [
        fid,
        fieldNames.get(fid) ?? null,
        n,
      ]);
    db.run(`UPDATE projects SET
    issues = (SELECT COUNT(*) FROM issues WHERE key LIKE projects.project || '-%'),
    with_changelog = (SELECT COUNT(*) FROM issues WHERE key LIKE projects.project || '-%' AND json_extract(data, '$.changelog') IS NOT NULL),
    restricted = (SELECT COUNT(*) FROM restricted WHERE project = projects.project),
    transition_samples = (SELECT COUNT(*) FROM raw WHERE kind = 'transitions' AND key LIKE projects.project || '|%'),
    exported_from = (SELECT MIN(fetched_at) FROM raw WHERE kind = 'search' AND key LIKE projects.project || ':%'),
    exported_to = (SELECT MAX(fetched_at) FROM raw WHERE kind = 'search' AND key LIKE projects.project || ':%')`);
    const projects = (
      db.query("SELECT project FROM projects ORDER BY project").all() as any[]
    )
      .map((r) => r.project)
      .join(",");
    db.run(
      "INSERT OR REPLACE INTO loader_state(key,value) VALUES ('jira.merged_at', ?), ('jira.projects', ?), ('jira.restricted', ?)",
      [
        new Date().toISOString(),
        projects,
        String(
          (db.query("SELECT COUNT(*) AS n FROM restricted").get() as any).n
        ),
      ]
    );
  })();
}
