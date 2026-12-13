// Use CQL only for explicitly inventoried IDs. A short chain can end at
// a retention boundary or at an expansion limit, so confirm gaps by listing.
function chainUrl(pages) {
  const depth = Math.max(...pages.map((p) => p.version_number - 1));
  if (depth < 1 || depth > 10 || pages.length > 20)
    throw Error("Invalid manifest batch");
  const expand = ["version", "space"];
  for (let i = 1; i <= depth; i++)
    for (const field of ["version", "space", "body.storage"])
      expand.push("history.previousVersion.content.".repeat(i) + field);
  return (
    "/rest/api/content/search?limit=20&cql=" +
    encodeURIComponent("id in (" + pages.map((p) => p.id).join(",") + ")") +
    "&expand=" +
    expand.join(",")
  );
}
function validate(page, r, n) {
  if (
    String(r?.id) !== String(page.id) ||
    r.type !== "page" ||
    r.version?.number !== n ||
    !Number.isSafeInteger(n) ||
    n < 1 ||
    !r.version.when ||
    !r.space?.key ||
    typeof r.body?.storage?.value !== "string"
  )
    throw Error("Unexpected version response");
}
async function chains(pages, get, record) {
  const path = chainUrl(pages);
  // Fall back to individual version lists for long expansion URLs. The
  // caller leaves these pages pending until it obtains a complete list.
  if (path.length > 3900) return false;
  const response = await get(path);
  if (response?.batchRejected) return false;
  if (!Array.isArray(response?.results))
    throw Error("Unexpected search response");
  const byId = new Map(pages.map((p) => [String(p.id), p]));
  for (let r of response.results) {
    const page = byId.get(String(r.id));
    if (!page) throw Error("Unexpected search result");
    byId.delete(String(r.id));
    if (
      r.space?.key !== page.space_key ||
      r.version?.number !== page.version_number
    )
      continue;
    for (let n = page.version_number - 1; n > 0; n--) {
      r = r.history?.previousVersion?.content;
      if (!r || r.version?.number !== n) break;
      validate(page, r, n);
      record(page, n, r);
    }
  }
  return true;
}
async function versions(page, get, record) {
  let start = 0,
    last = Infinity;
  const listed = new Set();
  for (;;) {
    const response = await get(
      "/rest/experimental/content/" +
        page.id +
        "/version?limit=50&start=" +
        start +
        "&expand=content.body.storage,content.version,content.space"
    );
    // A missing list is not evidence about any particular version.
    if (!response) return false;
    const rows = response.results;
    if (
      !Array.isArray(rows) ||
      response.start !== start ||
      response.size !== rows.length ||
      !rows.length
    )
      throw Error("Unexpected version list");
    for (const { number: n, content: r } of rows) {
      validate(page, r, n);
      if (n >= last) throw Error("Unexpected version order");
      last = n;
      if (n >= page.version_number) continue;
      listed.add(n);
      record(page, n, r);
    }
    if (!response._links?.next) break;
    start += rows.length;
  }
  for (let n = 1; n < page.version_number; n++)
    if (!listed.has(n)) record(page, n, null);
  return true;
}
module.exports = { chains, versions };
