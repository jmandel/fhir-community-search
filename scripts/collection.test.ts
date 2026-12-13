import { RawStore } from "../confluence/raw";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { initialize } from "../lib/collection";
import { stage, commitProjects } from "../jira/ingest";
import { transformIssue } from "../jira/model";
import { project } from "./project-release";

test("one private collection produces three independent, filtered search databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "community-"));
  const input = join(dir, "community.db");
  try {
    initialize(input);
    const db = new Database(input);
    const store = new RawStore(db);
    db.transaction(() => {
      store.put("page", 1, { value: "privatecanary" }, { pageId: 1 });
      store.indexPage(
        1,
        '<ac:structured-macro ac:name="jira"></ac:structured-macro>'
      );
    })();
    expect(db.query("select count(*) n from page_macros").get()).toEqual({
      n: 1,
    });
    db.exec(`
 insert into spaces(space_key,default_included,space_type,space_status) values ('FHIRI',1,'global','current'),('OTHER',1,'global','current');
 insert into pages(id,space_key,status,title,page_kind,plain_text,parent_id,ancestors_json,raw_json) values
 (1,'FHIRI','current','Shared','page','visible',null,'[]','privatecanary'),
 (2,'FHIRI','current','Hidden','page','privatecanary',null,'[]',null),
 (3,'FHIRI','current','Child','page','privatecanary',2,'[]',null),
 (4,'OTHER','current','Other','page','privatecanary',null,'[]',null);
 insert into page_refs(page_id,ref_type,ref_value) values(1,'test','visible'),(2,'test','privatecanary');
 insert into streams(id,name,is_web_public) values(1,'General',1),(2,'privatecanary',0);
 insert into messages(id,stream_id,stream_name,topic,content) values(1,1,'General','topic','visible'),(2,2,'privatecanary','topic','privatecanary');
 `);
    db.run(
      "insert into excluded_pages(id,space_key,reason,first_excluded_at,last_seen_at)values(2,'FHIRI','test','now','now')"
    );
    stage(db);
    for (const p of ["FHIR", "PSS"]) {
      const issue = {
        key: p + "-1",
        id: "1",
        fields: {
          project: { key: p },
          summary: p === "FHIR" ? "visible" : "privatecanary",
          comment: {
            comments: [{ body: "privatecanary", visibility: { type: "role" } }],
          },
        },
      };
      db.run("insert into incoming_issues(key,data) values(?,?)", [
        issue.key,
        JSON.stringify({
          ...transformIssue(issue),
          changelog: "privatecanary",
        }),
      ]);
      db.run("insert into incoming_raw(kind,key,body) values('search',?,?)", [
        p + ":0",
        gzipSync(JSON.stringify({ issues: [issue] })),
      ]);
    }
    expect(() => commitProjects(db, ["MISSING"])).toThrow();
    commitProjects(db, ["FHIR", "PSS"]);
    expect(db.query("select count(*) n from issues").get()).toEqual({ n: 2 });
    db.close();
    for (const [kind, table] of [
      ["jira", "issues"],
      ["confluence", "pages"],
      ["zulip", "messages"],
    ]) {
      const out = join(dir, kind + ".db");
      project(kind, input, out);
      const publicDB = new Database(out, { readonly: true });
      expect(publicDB.query(`select count(*) n from ${table}`).get()).toEqual({
        n: 1,
      });
      expect(
        publicDB
          .query(
            `select count(*) n from ${table}_fts where ${table}_fts match 'visible'`
          )
          .get()
      ).toEqual({ n: 1 });
      expect(
        publicDB
          .query(
            "select count(*) n from sqlite_master where name in ('attachment_blobs','raw','revisions','filter_dependencies','excluded_pages')"
          )
          .get()
      ).toEqual({ n: 0 });
      publicDB.close();
      expect(readFileSync(out).includes("privatecanary")).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
