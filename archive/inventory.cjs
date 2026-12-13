// No publication policy here. Collection reads the export's eligible global
// spaces only. Keep the manifest independent of the owning application.
const { DatabaseSync } = require("node:sqlite");
const { join } = require("node:path");
function inventory(root) {
  const db = new DatabaseSync(root, {
    readOnly: true,
  });
  try {
    return db
      .prepare(
        `SELECT p.id,p.space_key,p.version_number FROM pages p JOIN spaces s ON s.space_key=p.space_key
 WHERE p.is_deleted=0 AND upper(p.space_key)<>'HL7BM'
 AND s.default_included=1 AND s.excluded_reason IS NULL
 AND s.space_type='global' AND s.space_status='current'
 AND NOT EXISTS(SELECT 1 FROM excluded_pages e WHERE e.id=p.id)
 AND NOT EXISTS(SELECT 1 FROM json_each(p.ancestors_json) a JOIN excluded_pages e ON e.id=json_extract(a.value,'$.id'))
 ORDER BY p.version_when DESC,p.id`
      )
      .all();
  } finally {
    db.close();
  }
}
module.exports = { inventory };
