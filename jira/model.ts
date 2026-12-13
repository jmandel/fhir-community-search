// Shared normalization and indexing for private collection and public search.
import { Database } from "bun:sqlite";
export const FIELDS = "*all,issuelinks";
interface JiraIssue {
  key: string;
  id: string;
  fields: Record<string, any>;
}

interface IssueRef {
  key: string;
  summary?: string | null;
}

interface NormalizedIssueLink extends IssueRef {
  source: "duplicate_of" | "related_issues" | "issuelinks";
  relation: string;
  direction: "in" | "out";
  label: string;
  inward_label?: string;
  outward_label?: string;
  derived?: boolean;
}

// Map Jira custom field IDs to semantic names
const FIELD_MAP: Record<string, string> = {
  // Ballot & Voting
  customfield_10902: "selected_ballot",
  customfield_11402: "grouping",
  customfield_10510: "resolution_vote",
  customfield_10525: "vote_date",

  // Spec Categorization
  customfield_11302: "specification",
  customfield_11808: "raised_in_version",
  customfield_11807: "applied_for_version",
  customfield_11400: "work_group",
  customfield_11300: "related_artifacts",

  // Resolution Details
  customfield_10618: "resolution_description",
  customfield_10512: "change_category",
  customfield_10511: "change_impact",
  customfield_10702: "outstanding_negatives",
  customfield_10704: "pre_applied",

  // Links & References
  customfield_10612: "related_url",
  customfield_11301: "related_pages",
  customfield_10518: "related_sections",
  customfield_14905: "related_issues",
  customfield_14909: "duplicate_of",

  // Participation
  customfield_11000: "in_person_requested_by",

  // UTG / terminology change proposal fields (UP project)
  customfield_10410: "urgency",
  customfield_10402: "pending_reason",
  customfield_10423: "proposal_type",
  customfield_10424: "sponsor_approval_date",
  customfield_10425: "sponsor",
  customfield_10426: "proposal_description",
  customfield_12301: "negative_votes",
  customfield_12302: "osg_vote_weight",
  customfield_12303: "positive_votes",
  customfield_12304: "required_votes",
  customfield_12305: "super_vote_weight",
  customfield_12306: "total_votes_cast",
  customfield_12308: "osg_voters",
  customfield_12309: "super_voters",
  customfield_12311: "vote_casters",
  customfield_12600: "osg_voter_requirement_met",
  customfield_12601: "osg_voters_cda",
  customfield_12602: "osg_voters_external",
  customfield_12603: "osg_voters_realm_specific",
  customfield_12604: "osg_voters_v2",
  customfield_12605: "osg_voters_v3",
  customfield_12606: "proposal_rationale",
  customfield_13100: "published_example",
  customfield_13101: "osg_voters_unified",
  customfield_13102: "osg_voter_international_requirement_met",
  customfield_13103: "osg_voters_international",
  customfield_13104: "osg_voters_vocabulary",
  customfield_13105: "expiry",
  customfield_13106: "osg_voters_fhir",
  customfield_13107: "osg_voter_vocabulary_requirement_met",
  customfield_13108: "osg_voter_family_requirement_met",
  customfield_13200: "positive_voters",
  customfield_13201: "negative_voters",
  customfield_13305: "change_objects",
  customfield_13800: "osg_voter_cda_requirement_met",
  customfield_13801: "osg_voter_fhir_requirement_met",
  customfield_13802: "osg_voter_v2_requirement_met",
  customfield_13803: "osg_voter_v3_requirement_met",
  customfield_13804: "osg_voter_external_requirement_met",
  customfield_13805: "osg_voter_realm_specific_requirement_met",
  customfield_13806: "osg_voter_unified_requirement_met",
  customfield_13901: "vote_tally_status",
  customfield_14200: "pro_forma_information",
  customfield_14800: "osg_voters_terminology",
  customfield_14801: "osg_voter_terminology_requirement_met",
  customfield_15100: "osg_voters_v3_cda",
  customfield_15101: "osg_voter_v3_cda_requirement_met",
  customfield_15400: "external_metadata_record_addition_or_update",
};

// Fields to skip (system/UI/junk)
const SKIP_FIELDS = new Set([
  "customfield_11200", // Development - internal Jira stuff
  "customfield_14904", // Block Vote - HTML link, redundant
  "customfield_14600", // emaildomainsearcher
  "customfield_10000", // Rank
  "customfield_10500", // issueFunction
  "customfield_10001", // Sprint
  "customfield_10002", // Epic Link
  "customfield_14000", // Flagged
  "customfield_14400", // Team
  "customfield_14401", // Parent Link
  "customfield_14402", // Target start
  "customfield_14403", // Target end
  "customfield_14404", // Original story points
  "customfield_11401", // Scheduling
  "customfield_11101", // Message - Vote Negative
  "customfield_11102", // Message - Vote Affirmative
  "customfield_11103", // Message - Issue Guidance Comment
  "customfield_11105", // Message - Issue Guidance Technical Correction
  "customfield_11106", // Message - Issue Guidance Change Request
  "customfield_11600", // Message - Vote Remove
  "customfield_11601", // Message - Vote Withdraw
  "customfield_11602", // Message - Vote Retract
  "customfield_11800", // Message - Transition Reopen
  "customfield_11801", // Message - Transition Non-duplicate
  "customfield_11803", // Message - Transition Duplicate
  "customfield_14906", // Message - Manage related issues
  "customfield_14907", // Duplicate Voted Issue
  "customfield_14908", // Message - Transition Voted Duplicate
  "workratio",
  "watches",
  "lastViewed",
  "archiveddate",
  "archivedby",
  "project", // Covered by the Jira issue key/project scope
]);

function issueRefFromJiraIssue(issue: any): IssueRef | null {
  if (!issue?.key) return null;
  return {
    key: issue.key,
    summary: issue.fields?.summary || null,
  };
}

function addLink(links: NormalizedIssueLink[], link: NormalizedIssueLink) {
  if (!link.key) return;

  const signature = linkSignature(link);

  if (!links.some((existing) => linkSignature(existing) === signature)) {
    links.push(link);
  }
}

function linkSignature(link: NormalizedIssueLink): string {
  return [
    link.source,
    link.relation,
    link.direction,
    link.label,
    link.key,
    link.derived ? "derived" : "direct",
  ].join("\t");
}

function buildCustomLinks(
  source: "duplicate_of" | "related_issues",
  refs: IssueRef | IssueRef[] | null | undefined
): NormalizedIssueLink[] {
  const links: NormalizedIssueLink[] = [];
  const values = Array.isArray(refs) ? refs : refs ? [refs] : [];

  for (const ref of values) {
    if (!ref?.key) continue;
    if (source === "duplicate_of") {
      addLink(links, {
        source,
        relation: "duplicate",
        direction: "out",
        label: "duplicates",
        inward_label: "is duplicated by",
        outward_label: "duplicates",
        key: ref.key,
        summary: ref.summary || null,
      });
    } else {
      addLink(links, {
        source,
        relation: "related",
        direction: "out",
        label: "relates to",
        inward_label: "relates to",
        outward_label: "relates to",
        key: ref.key,
        summary: ref.summary || null,
      });
    }
  }

  return links;
}

function buildStandardIssueLinks(
  linksField: any[] | null | undefined
): NormalizedIssueLink[] {
  const links: NormalizedIssueLink[] = [];

  for (const link of linksField || []) {
    const inward = link.inwardIssue;
    const outward = link.outwardIssue;
    const target = inward || outward;
    const ref = issueRefFromJiraIssue(target);
    if (!ref) continue;

    const direction = inward ? "in" : "out";
    const inwardLabel = link.type?.inward || "inward link";
    const outwardLabel = link.type?.outward || "outward link";

    addLink(links, {
      source: "issuelinks",
      relation: link.type?.name || "issue link",
      direction,
      label: inward ? inwardLabel : outwardLabel,
      inward_label: inwardLabel,
      outward_label: outwardLabel,
      key: ref.key,
      summary: ref.summary || null,
    });
  }

  return links;
}

/** Extract simple value from Jira field objects */
function extractValue(val: any): any {
  if (val === null || val === undefined) return null;

  // Arrays - recursively extract
  if (Array.isArray(val)) {
    const extracted = val.map((v) => extractValue(v)).filter((v) => v !== null);
    return extracted.length > 0 ? extracted : null;
  }

  // Objects with common Jira patterns
  if (typeof val === "object") {
    if (Object.keys(val).length === 0) return null;
    // Issue reference (for related_issues, duplicate_of)
    if (val.key && val.fields) {
      return issueRefFromJiraIssue(val);
    }
    // User object
    if (val.displayName && val.name) {
      return { name: val.displayName, username: val.name };
    }
    // Option object (for dropdowns)
    if (val.value !== undefined) return val.value;
    if (val.name !== undefined) return val.name;
    // Status/resolution objects
    if (val.name) return val.name;
    // Keep other objects as-is
    return val;
  }

  return val;
}

function searchableText(value: any): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value))
    return value.map(searchableText).filter(Boolean).join("\n");
  if (typeof value === "object")
    return Object.values(value).map(searchableText).filter(Boolean).join("\n");
  return "";
}

function hasExtractedValue(value: any): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Transform raw Jira issue to clean JSON document */
export function transformIssue(raw: JiraIssue): Record<string, any> {
  const f = raw.fields;
  const doc: Record<string, any> = {
    key: raw.key,
    url: `https://jira.hl7.org/browse/${raw.key}`,
    project: f.project?.key || raw.key.split("-")[0],
  };

  // Standard fields with explicit mapping
  doc.summary = f.summary || null;
  doc.description = f.description || null;
  doc.status = extractValue(f.status);
  doc.status_category = f.status?.statusCategory?.key || null;
  doc.status_category_name = f.status?.statusCategory?.name || null;
  doc.resolution = extractValue(f.resolution);
  doc.priority = extractValue(f.priority);
  doc.issue_type = extractValue(f.issuetype);
  doc.created_at = f.created || null;
  doc.updated_at = f.updated || null;
  doc.resolved_at = f.resolutiondate || null;

  // People
  doc.reporter = extractValue(f.reporter);
  doc.assignee = extractValue(f.assignee);
  doc.creator = extractValue(f.creator);

  // Labels and components
  doc.labels = f.labels?.length > 0 ? f.labels : null;
  doc.components = f.components?.map((c: any) => c.name).filter(Boolean);
  if (doc.components?.length === 0) doc.components = null;

  // Attachments
  if (f.attachment?.length > 0) {
    doc.attachments = f.attachment.map((a: any) => ({
      filename: a.filename,
      size: a.size,
      url: a.content,
      created: a.created,
    }));
  }

  // Comments
  const comments = f.comment?.comments || [];
  if (comments.length > 0) {
    doc.comments = comments.map((c: any) => ({
      author: extractValue(c.author),
      body: c.body,
      created_at: c.created,
    }));
  }

  // Subtasks
  if (f.subtasks?.length > 0) {
    doc.subtasks = f.subtasks.map((s: any) => ({
      key: s.key,
      summary: s.fields?.summary,
      status: s.fields?.status?.name,
    }));
  }

  // Custom fields - map to semantic names
  for (const [jiraField, semanticName] of Object.entries(FIELD_MAP)) {
    const val = extractValue(f[jiraField]);
    if (hasExtractedValue(val)) {
      doc[semanticName] = val;
    }
  }

  const unmappedCustomFields: Record<string, any> = {};
  for (const [fieldId, rawValue] of Object.entries(f)) {
    if (
      !fieldId.startsWith("customfield_") ||
      FIELD_MAP[fieldId] ||
      SKIP_FIELDS.has(fieldId)
    )
      continue;
    const val = extractValue(rawValue);
    if (hasExtractedValue(val)) {
      unmappedCustomFields[fieldId] = val;
    }
  }
  if (Object.keys(unmappedCustomFields).length > 0) {
    doc.unmapped_custom_fields = unmappedCustomFields;
  }

  const links: NormalizedIssueLink[] = [];
  for (const link of buildStandardIssueLinks(f.issuelinks))
    addLink(links, link);
  for (const link of buildCustomLinks("duplicate_of", doc.duplicate_of))
    addLink(links, link);
  for (const link of buildCustomLinks("related_issues", doc.related_issues))
    addLink(links, link);
  if (links.length > 0) doc.links = links;

  return doc;
}

function createDatabase(dbPath: string): Database {
  const db = new Database(dbPath);

  db.exec("PRAGMA journal_mode = WAL");

  db.exec("DROP TABLE IF EXISTS issues_fts");
  db.exec("DROP TABLE IF EXISTS loader_state");
  db.exec("DROP TABLE IF EXISTS issues");

  // Simple schema: key + JSON document
  db.exec(`
    CREATE TABLE issues (
      key TEXT PRIMARY KEY,
      data JSON NOT NULL
    )
  `);

  createIssuesFtsTable(db);
  createStateTable(db);

  return db;
}

function createIssuesFtsTable(db: Database) {
  // FTS5 index on searchable text fields. This is contentless, so rowid is
  // the stable link back to issues.rowid; column values are not readable.
  db.exec(`
    CREATE VIRTUAL TABLE issues_fts USING fts5(
      key,
      summary,
      description,
      specification,
      work_group,
      related_artifacts,
      resolution_description,
      labels,
      comments_text,
      custom_fields_text,
      content='',
      contentless_delete=1
    )
  `);
}

function createStateTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loader_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
}

function upsertIssueFts(db: Database, rowid: number, doc: Record<string, any>) {
  // Build FTS content
  const commentsText = doc.comments?.map((c: any) => c.body).join("\n") || "";
  const labelsText = Array.isArray(doc.labels)
    ? doc.labels.join(" ")
    : doc.labels || "";
  const artifactsText = Array.isArray(doc.related_artifacts)
    ? doc.related_artifacts.join(" ")
    : doc.related_artifacts || "";
  const specText = Array.isArray(doc.specification)
    ? doc.specification.join(" ")
    : doc.specification || "";
  const wgText = Array.isArray(doc.work_group)
    ? doc.work_group.join(" ")
    : doc.work_group || "";
  const customFieldsText = [
    ...Object.values(FIELD_MAP).map((fieldName) =>
      searchableText(doc[fieldName])
    ),
    searchableText(doc.unmapped_custom_fields),
  ]
    .filter(Boolean)
    .join("\n");

  // Delete old FTS entry if exists, then insert new at the same rowid as issues.
  db.prepare(`DELETE FROM issues_fts WHERE rowid = ?`).run(rowid);
  db.prepare(
    `
    INSERT INTO issues_fts (rowid, key, summary, description, specification, work_group,
                            related_artifacts, resolution_description, labels, comments_text,
                            custom_fields_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
  ).run(
    rowid,
    doc.key,
    doc.summary || "",
    doc.description || "",
    specText,
    wgText,
    artifactsText,
    doc.resolution_description || "",
    labelsText,
    commentsText,
    customFieldsText
  );
}

function rebuildIssueFts(db: Database) {
  db.transaction(() => {
    console.log("Rebuilding Jira FTS index...");
    db.exec("DROP TABLE IF EXISTS issues_fts");
    createIssuesFtsTable(db);

    const rows = db
      .query("SELECT rowid, data FROM issues")
      .iterate() as Iterable<any>;
    for (const row of rows) {
      upsertIssueFts(db, row.rowid, JSON.parse(row.data));
    }
  })();
}

function inverseLink(
  link: NormalizedIssueLink,
  sourceIssue: any
): NormalizedIssueLink | null {
  if (!sourceIssue?.key || link.key === sourceIssue.key) return null;

  const direction = link.direction === "out" ? "in" : "out";
  const label =
    direction === "in"
      ? link.inward_label || link.label
      : link.outward_label || link.label;

  return {
    source: link.source,
    relation: link.relation,
    direction,
    label,
    inward_label: link.inward_label,
    outward_label: link.outward_label,
    key: sourceIssue.key,
    summary: sourceIssue.summary || null,
    derived: true,
  };
}

function sortLinks(links: NormalizedIssueLink[]): NormalizedIssueLink[] {
  return [...links].sort((a, b) =>
    [a.derived ? "1" : "0", a.source, a.relation, a.direction, a.key, a.label]
      .join("\t")
      .localeCompare(
        [
          b.derived ? "1" : "0",
          b.source,
          b.relation,
          b.direction,
          b.key,
          b.label,
        ].join("\t")
      )
  );
}

function rebuildDerivedLinks(db: Database) {
  console.log("Rebuilding derived Jira issue links...");

  const rows = db.query("SELECT key, data FROM issues").all() as any[];
  const docs = new Map<string, any>();
  const changed = new Set<string>();

  for (const row of rows) {
    const doc = JSON.parse(row.data);
    if (Array.isArray(doc.links)) {
      const directLinks = doc.links.filter(
        (link: NormalizedIssueLink) => !link.derived
      );
      if (directLinks.length !== doc.links.length) changed.add(doc.key);
      if (directLinks.length > 0) {
        doc.links = sortLinks(directLinks);
      } else {
        delete doc.links;
      }
    }
    docs.set(doc.key, doc);
  }

  for (const doc of docs.values()) {
    for (const link of doc.links || []) {
      if (link.derived || !docs.has(link.key)) continue;
      const target = docs.get(link.key);
      const inverse = inverseLink(link, doc);
      if (!inverse) continue;

      const targetLinks = Array.isArray(target.links) ? target.links : [];
      const before = targetLinks.length;
      addLink(targetLinks, inverse);
      if (targetLinks.length !== before) {
        target.links = sortLinks(targetLinks);
        changed.add(target.key);
      }
    }
  }

  if (changed.size === 0) return;

  const update = db.prepare("UPDATE issues SET data = ? WHERE key = ?");
  db.exec("BEGIN");
  try {
    for (const key of changed) {
      const doc = docs.get(key);
      update.run(JSON.stringify(doc), key);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function createIndexes(db: Database) {
  console.log("Creating indexes...");
  // JSON indexes for common queries
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_status ON issues(json_extract(data, '$.status'))`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_status_category ON issues(json_extract(data, '$.status_category'))`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_resolution ON issues(json_extract(data, '$.resolution'))`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_created ON issues(json_extract(data, '$.created_at'))`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_updated ON issues(json_extract(data, '$.updated_at'))`
  );
}

export { createDatabase, createIndexes, rebuildDerivedLinks, rebuildIssueFts };
