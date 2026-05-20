#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/publish-db-releases.sh [all|jira|zulip|confluence] [--dry-run] [--no-upload]

Vacuum, gzip, and publish the moving database release assets:
  jira-latest  -> jira-data.db.gz
  zulip-latest -> zulip-data.db.gz
  confluence-latest -> confluence-data.db.gz

Options:
  --dry-run    Vacuum/compress and print the release commands without uploading.
  --no-upload  Vacuum/compress only.

Environment:
  DATE         Snapshot date for release titles/notes (default: current UTC date).
  GH_REPO      GitHub repo for gh commands (default: jmandel/fhir-community-search).
USAGE
}

target="all"
dry_run=0
no_upload=0

for arg in "$@"; do
  case "$arg" in
    all|jira|zulip|confluence) target="$arg" ;;
    --dry-run) dry_run=1 ;;
    --no-upload) no_upload=1 ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

DATE="${DATE:-$(date -u +%Y-%m-%d)}"
GH_REPO="${GH_REPO:-jmandel/fhir-community-search}"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

need bun
need gzip
need sha256sum
if [[ "$no_upload" -eq 0 && "$dry_run" -eq 0 ]]; then
  need gh
fi

vacuum_db() {
  local db="$1"
  bun -e '
    import { Database } from "bun:sqlite";
    const path = Bun.argv[1];
    const db = new Database(path);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
    db.exec("PRAGMA optimize");
    const free = db.query("PRAGMA freelist_count").get().freelist_count;
    const pages = db.query("PRAGMA page_count").get().page_count;
    db.close();
    console.log(`${path}: freelist=${free} pages=${pages}`);
  ' "$db"
}

prepare_release_db() {
  local kind="$1"
  local db="$2"
  if [[ "$kind" != "confluence" ]]; then
    return
  fi

  echo "==> Stripping Confluence raw API payloads"
  bun -e '
    import { Database } from "bun:sqlite";
    const path = Bun.argv[1];
    const db = new Database(path);
    const before = db.query("SELECT COUNT(*) AS cnt FROM pages WHERE raw_json IS NOT NULL").get().cnt;
    if (before) {
      db.exec("UPDATE pages SET raw_json = NULL WHERE raw_json IS NOT NULL");
    }
    db.close();
    console.log(`${path}: raw_json_stripped=${before}`);
  ' "$db"
}

stats_json() {
  local kind="$1"
  local db_path="$2"
  bun -e '
    import { Database } from "bun:sqlite";
    const kind = Bun.argv[1];
    const path = Bun.argv[2];
    const db = new Database(path, { readonly: true });
    let stats;
    if (kind === "jira") {
      stats = db.query(`
        SELECT
          (SELECT COUNT(*) FROM issues) AS issues,
          (SELECT COUNT(*) FROM issues_fts) AS fts,
          (SELECT MAX(json_extract(data, "$.updated_at")) FROM issues) AS max_updated
      `).get();
    } else if (kind === "zulip") {
      stats = db.query(`
        SELECT
          (SELECT COUNT(*) FROM messages) AS messages,
          (SELECT COUNT(*) FROM messages_fts) AS fts,
          (SELECT MAX(id) FROM messages) AS max_id,
          (SELECT MAX(timestamp) FROM messages) AS max_timestamp
      `).get();
      if (stats.max_timestamp) {
        stats.max_timestamp_iso = new Date(stats.max_timestamp * 1000).toISOString();
      }
    } else if (kind === "confluence") {
      stats = db.query(`
        SELECT
          (SELECT COUNT(*) FROM pages WHERE is_deleted = 0) AS pages,
          (SELECT COUNT(*) FROM pages_fts) AS fts,
          (SELECT COUNT(DISTINCT space_key) FROM pages WHERE is_deleted = 0) AS spaces,
          (SELECT MAX(version_when) FROM pages WHERE is_deleted = 0) AS max_updated
      `).get();
      stats.by_space = db.query(`
        SELECT space_key, COUNT(*) AS pages, MAX(version_when) AS max_updated
        FROM pages
        WHERE is_deleted = 0
        GROUP BY space_key
        ORDER BY pages DESC, space_key
      `).all();
    } else {
      throw new Error(`Unknown kind: ${kind}`);
    }
    const state = db.query("SELECT key, value FROM loader_state ORDER BY key").all();
    db.close();
    console.log(JSON.stringify({ stats, state }, null, 2));
  ' "$kind" "$db_path"
}

assert_counts() {
  local kind="$1"
  local db_path="$2"
  bun -e '
    import { Database } from "bun:sqlite";
    const kind = Bun.argv[1];
    const path = Bun.argv[2];
    const db = new Database(path, { readonly: true });
    let row;
    if (kind === "jira") {
      row = db.query("SELECT (SELECT COUNT(*) FROM issues) AS docs, (SELECT COUNT(*) FROM issues_fts) AS fts").get();
    } else if (kind === "zulip") {
      row = db.query("SELECT (SELECT COUNT(*) FROM messages) AS docs, (SELECT COUNT(*) FROM messages_fts) AS fts").get();
    } else if (kind === "confluence") {
      row = db.query("SELECT (SELECT COUNT(*) FROM pages) AS docs, (SELECT COUNT(*) FROM pages_fts) AS fts").get();
    } else {
      throw new Error(`Unknown kind: ${kind}`);
    }
    db.close();
    if (row.docs !== row.fts) {
      throw new Error(`${path}: FTS count mismatch docs=${row.docs} fts=${row.fts}`);
    }
  ' "$kind" "$db_path"
}

publish_one() {
  local kind="$1"
  local db_path="$2"
  local asset="$3"
  local tag="$4"
  local title="$5"

  [[ -f "$db_path" ]] || {
    echo "Missing database: $db_path" >&2
    exit 1
  }

  prepare_release_db "$kind" "$db_path"

  echo "==> Vacuuming $db_path"
  vacuum_db "$db_path"
  assert_counts "$kind" "$db_path"

  echo "==> Compressing $db_path -> $asset"
  gzip -9 -c "$db_path" > "$asset"

  local size sha stats notes download_url
  size="$(du -h "$asset" | awk "{print \$1}")"
  sha="$(sha256sum "$asset" | awk "{print \$1}")"
  stats="$(stats_json "$kind" "$db_path")"
  download_url="https://github.com/${GH_REPO}/releases/download/${tag}/${asset}"
  notes=$'Snapshot date (UTC): '"$DATE"$'\nAsset: '"$asset"$' (gzip-compressed SQLite)\nSize: '"$size"$'\nSHA256: '"$sha"$'\nDownload: '"$download_url"$'\n\nStats:\n'"$stats"

  echo "==> $asset"
  echo "size=$size"
  echo "sha256=$sha"

  if [[ "$no_upload" -eq 1 ]]; then
    echo "Skipping upload due to --no-upload."
    return
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    echo "Dry run. Would publish $asset to $tag in $GH_REPO."
    return
  fi

  if gh release view "$tag" --repo "$GH_REPO" >/dev/null 2>&1; then
    gh release upload "$tag" "$asset" --clobber --repo "$GH_REPO"
  else
    gh release create "$tag" "$asset" --title "$title" --notes "$notes" --repo "$GH_REPO"
  fi
  gh release edit "$tag" --title "$title" --notes "$notes" --repo "$GH_REPO"
}

case "$target" in
  all|jira)
    publish_one \
      jira \
      jira/data.db \
      jira-data.db.gz \
      jira-latest \
      "FHIR Community Search - Jira Data - ${DATE}"
    ;;
esac

case "$target" in
  all|zulip)
    publish_one \
      zulip \
      zulip/data.db \
      zulip-data.db.gz \
      zulip-latest \
      "FHIR Community Search - Zulip Data - ${DATE}"
    ;;
esac

case "$target" in
  all|confluence)
    publish_one \
      confluence \
      confluence/data.db \
      confluence-data.db.gz \
      confluence-latest \
      "FHIR Community Search - Confluence Data - ${DATE}"
    ;;
esac
