// Raw responses and macro indexes live alongside their parent pages.
import { Database } from "bun:sqlite";
import { extractMacros } from "./text";
export class RawStore {
  private putStmt;
  constructor(private db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS raw_items (
        kind TEXT NOT NULL,          -- page | comment | attachment | template | space
        id TEXT NOT NULL,
        space_key TEXT,
        page_id INTEGER,             -- owning page for comments and attachments; the page itself for pages
        version INTEGER,
        fetched_at TEXT NOT NULL,
        json_bytes INTEGER NOT NULL, -- uncompressed size
        data BLOB NOT NULL,          -- zstd(JSON)
        PRIMARY KEY (kind, id)
      );
      CREATE INDEX IF NOT EXISTS idx_raw_page ON raw_items(page_id);
      CREATE INDEX IF NOT EXISTS idx_raw_space ON raw_items(space_key, kind);

      CREATE TABLE IF NOT EXISTS page_macros (
        page_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,        -- document order
        macro_name TEXT NOT NULL,
        params_json TEXT NOT NULL,   -- the macro's own ac:parameter values
        parent_seq INTEGER,          -- enclosing macro, if nested
        has_body INTEGER NOT NULL,   -- has a rich-text or plain-text body
        PRIMARY KEY (page_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_page_macros_name ON page_macros(macro_name);

      CREATE TABLE IF NOT EXISTS page_elements (
        page_id INTEGER NOT NULL,
        element TEXT NOT NULL,       -- e.g. ac:structured-macro, ri:page, ac:task, at:var
        count INTEGER NOT NULL,
        PRIMARY KEY (page_id, element)
      );
      CREATE INDEX IF NOT EXISTS idx_page_elements_element ON page_elements(element);
    `);
    this.putStmt = this.db.prepare(`
      INSERT INTO raw_items (kind, id, space_key, page_id, version, fetched_at, json_bytes, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET
        space_key = excluded.space_key, page_id = excluded.page_id, version = excluded.version,
        fetched_at = excluded.fetched_at, json_bytes = excluded.json_bytes, data = excluded.data
    `);
  }

  put(
    kind: string,
    id: string | number,
    item: unknown,
    meta: { space?: string; pageId?: number; version?: number | null } = {}
  ) {
    const json = JSON.stringify(item);
    const data = Bun.zstdCompressSync(Buffer.from(json), { level: 9 });
    this.putStmt.run(
      kind,
      String(id),
      meta.space ?? null,
      meta.pageId ?? null,
      meta.version ?? null,
      new Date().toISOString(),
      json.length,
      data
    );
  }

  has(kind: string, id: string | number): boolean {
    return Boolean(
      this.db
        .query("SELECT 1 FROM raw_items WHERE kind = ? AND id = ?")
        .get(kind, String(id))
    );
  }

  indexPage(pageId: number, storage: string) {
    const { macros, elements } = extractMacros(storage);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM page_macros WHERE page_id = ?").run(pageId);
      this.db
        .prepare("DELETE FROM page_elements WHERE page_id = ?")
        .run(pageId);
      const m = this.db.prepare(
        "INSERT INTO page_macros (page_id, seq, macro_name, params_json, parent_seq, has_body) VALUES (?, ?, ?, ?, ?, ?)"
      );
      for (const macro of macros)
        m.run(
          pageId,
          macro.seq,
          macro.name,
          JSON.stringify(macro.params),
          macro.parentSeq,
          macro.hasBody ? 1 : 0
        );
      const e = this.db.prepare(
        "INSERT INTO page_elements (page_id, element, count) VALUES (?, ?, ?)"
      );
      for (const [element, count] of elements) e.run(pageId, element, count);
    })();
  }

  /** Remove a page and everything attached to it. */
  purgePage(pageId: number) {
    this.db
      .prepare(
        "DELETE FROM raw_items WHERE page_id = ? OR (kind = 'page' AND id = ?)"
      )
      .run(pageId, String(pageId));
    this.db.prepare("DELETE FROM page_macros WHERE page_id = ?").run(pageId);
    this.db.prepare("DELETE FROM page_elements WHERE page_id = ?").run(pageId);
  }

  purgeSpace(space: string) {
    this.db
      .prepare(
        "DELETE FROM page_macros WHERE page_id IN (SELECT page_id FROM raw_items WHERE kind = 'page' AND space_key = ?)"
      )
      .run(space);
    this.db
      .prepare(
        "DELETE FROM page_elements WHERE page_id IN (SELECT page_id FROM raw_items WHERE kind = 'page' AND space_key = ?)"
      )
      .run(space);
    this.db.prepare("DELETE FROM raw_items WHERE space_key = ?").run(space);
  }

  /** Drop comment/attachment rows of a space not refreshed by this full run. */
  pruneSpace(
    space: string,
    kind: "comment" | "attachment" | "template",
    keepIds: Set<string>
  ) {
    const rows = this.db
      .query("SELECT id FROM raw_items WHERE space_key = ? AND kind = ?")
      .all(space, kind) as any[];
    const del = this.db.prepare(
      "DELETE FROM raw_items WHERE kind = ? AND id = ?"
    );
    for (const row of rows) if (!keepIds.has(row.id)) del.run(kind, row.id);
  }

  summary(): string {
    const rows = this.db
      .query(
        "SELECT kind, COUNT(*) AS n, SUM(json_bytes) AS json, SUM(length(data)) AS zst FROM raw_items GROUP BY kind ORDER BY kind"
      )
      .all() as any[];
    const parts = rows.map(
      (r) =>
        `${r.kind} ${r.n} (${(r.json / 1e6).toFixed(0)} MB JSON -> ${(
          r.zst / 1e6
        ).toFixed(0)} MB)`
    );
    return parts.join(", ");
  }
}
