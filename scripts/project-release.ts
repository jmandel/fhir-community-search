import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import * as jira from "../jira/model";
import * as zulip from "../zulip/download";
import policy from "./release-policy.json";

// A new file has no source freelist, FTS segments or unselected tables.
function confluence(source: Database, out: Database) {
  out.exec(
    readFileSync(new URL("./confluence-public.sql", import.meta.url), "utf8")
  );
  const columns = (out.query("pragma table_info(pages)").all() as any[])
    .map((r) => r.name)
    .filter((name) => !["raw_json", "body_export_view"].includes(name));
  const put = out.prepare(
    `insert into pages(${columns}) values(${columns.map(() => "?")})`
  );
  const refs = out.prepare("insert into page_refs values(?,?,?,?,?)");
  const allowed = source.query(`WITH RECURSIVE eligible AS (
 SELECT p.id,p.parent_id,p.space_key FROM pages p JOIN spaces s USING(space_key)
 WHERE p.is_deleted=0 AND p.status='current' AND p.space_key IN (SELECT value FROM json_each(?))
 AND upper(p.space_key)<>'HL7BM' AND s.default_included=1 AND s.excluded_reason IS NULL
 AND s.space_type='global' AND s.space_status='current'
 AND NOT EXISTS (SELECT 1 FROM excluded_pages e WHERE e.id=p.id)
 AND NOT EXISTS (SELECT 1 FROM json_each(p.ancestors_json) a JOIN excluded_pages e ON e.id=json_extract(a.value,'$.id'))
 ), tree AS (
 SELECT id,space_key FROM eligible WHERE parent_id is null
 UNION ALL SELECT e.id,e.space_key FROM eligible e JOIN tree t ON e.parent_id=t.id AND t.space_key=e.space_key
 ) SELECT id FROM tree`);
  const pages = new Set(
    (allowed.all(JSON.stringify(policy.confluenceSpaces)) as any[]).map(
      (p) => p.id
    )
  );
  out.transaction(() => {
    for (const row of source
      .query("select " + columns + " from pages")
      .iterate() as any) {
      if (pages.has(row.id)) put.run(...columns.map((c) => row[c]));
    }
    for (const r of source
      .query("select page_id,ref_type,ref_value,url,context from page_refs")
      .iterate() as any)
      if (pages.has(r.page_id))
        refs.run(r.page_id, r.ref_type, r.ref_value, r.url, r.context);
    out.exec(
      "insert into spaces(space_key,name,default_included,page_count) select space_key,max(space_name),1,count(*) from pages group by space_key"
    );
  })();
  if (!pages.size) throw Error("No eligible Confluence pages");
}

function issues(source: Database, out: Database) {
  const keys = new Set(
    (
      source
        .query(
          "select key from issues where not exists (select 1 from restricted r where r.key=issues.key)"
        )
        .all() as any[]
    )
      .map((r) => r.key)
      .filter((k) => policy.jiraProjects.includes(k.split("-")[0]))
  );
  const read = (row: any) => JSON.parse(gunzipSync(row.body).toString());
  const comments = new Map<string, any[]>();
  for (const r of source
    .query("select key,body from raw where kind='comments' order by id")
    .iterate() as any) {
    const key = r.key.split(":")[0];
    comments.set(key, [...(comments.get(key) ?? []), ...read(r).comments]);
  }
  const insert = out.prepare("insert or replace into issues values(?,?)");
  out.transaction(() => {
    for (const row of source
      .query("select body from raw where kind='search' order by id")
      .iterate() as any)
      for (const issue of read(row).issues) {
        if (!keys.has(issue.key)) continue;
        const f = issue.fields;
        if (f.security || f.project?.key !== issue.key.split("-")[0])
          throw Error("Inconsistent Jira access or project");
        const all = comments.get(issue.key) ?? f.comment?.comments ?? [];
        if (all.length < (f.comment?.total ?? 0))
          throw Error("Incomplete Jira comments");
        f.comment = {
          comments: all.filter(
            (c: any) => !c.visibility && c.jsdPublic !== false
          ),
        };
        const doc = jira.transformIssue(issue);
        for (const field of Object.keys(doc))
          if (!policy.jiraFields.includes(field)) delete doc[field];
        for (const field of ["links", "subtasks"])
          if (doc[field])
            doc[field] = doc[field].filter((l: any) => keys.has(l.key));
        insert.run(doc.key, JSON.stringify(doc));
      }
  })();
  if (
    !keys.size ||
    (out.query("select count(*) n from issues").get() as any).n !== keys.size
  )
    throw Error("Incomplete Jira source");
  jira.rebuildDerivedLinks(out);
  jira.rebuildIssueFts(out);
  jira.createIndexes(out);
}

function messages(source: Database, out: Database) {
  const put = out.prepare(
    "insert into streams(id,name,description,is_web_public) values(?,?,?,1)"
  );
  const cols = (out.query("pragma table_info(messages)").all() as any[]).map(
    (r) => r.name
  );
  const add = out.prepare(
    `insert into messages(${cols}) values(${cols.map(() => "?")})`
  );
  out.transaction(() => {
    const allowed = new Set<number>();
    for (const r of source
      .query("select id,name,description from streams where is_web_public=1")
      .iterate() as any) {
      if (zulip.DEFAULT_EXCLUDED_STREAM_NAMES.includes(r.name)) continue;
      allowed.add(r.id);
      put.run(r.id, r.name, r.description);
    }
    for (const r of source
      .query(
        "select " +
          cols.map((c) => "m." + c) +
          " from messages m join streams s on m.stream_id=s.id where s.is_web_public=1"
      )
      .iterate() as any)
      if (allowed.has(r.stream_id)) add.run(...cols.map((c) => r[c]));
  })();
  zulip.createIndexes(out);
  out.exec(
    "update streams set message_count=(select count(*) from messages where stream_id=streams.id)"
  );
  if (!out.query("select 1 from messages limit 1").get())
    throw Error("No public messages");
}

export function project(kind: string, input: string, path: string) {
  if (existsSync(path)) throw Error("Release destination already exists");
  const source = new Database(input, { readonly: true });
  const out =
    kind === "jira"
      ? jira.createDatabase(path)
      : kind === "zulip"
      ? zulip.createDatabase(path)
      : new Database(path);
  try {
    source.exec("BEGIN");
    if (kind === "confluence") confluence(source, out);
    else if (kind === "jira") issues(source, out);
    else if (kind === "zulip") messages(source, out);
    else throw Error("Unknown release");
    const fts =
      kind === "jira"
        ? "issues_fts"
        : kind === "zulip"
        ? "messages_fts"
        : "pages_fts";
    out.exec(`insert into ${fts}(${fts},rank) values('integrity-check',1)`);
  } finally {
    source.close();
    out.close();
  }
}
if (import.meta.main) project(Bun.argv[2], Bun.argv[3], Bun.argv[4]);
