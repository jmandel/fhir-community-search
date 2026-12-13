// One collection, independent resumable workers.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { join, resolve } = require("node:path");
const { inventory } = require("./inventory.cjs");
process.umask(0o077);
const data = resolve(
  process.env.COMMUNITY_DB ||
    join(
      process.env.STOKE_EXPORTS || join(__dirname, "../exports"),
      "community.db"
    )
);
const root = resolve(
  process.env.STOKE_ARCHIVE || join(__dirname, "../.archive")
);
const request = process.argv[2] && resolve(process.argv[2]);
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const pages = inventory(data);
if (!pages.length) throw Error("Empty export");
const priority = request
  ? JSON.parse(fs.readFileSync(join(request, "pages.json"), "utf8"))
  : [];
const byId = new Map(pages.map((p) => [p.id, p]));
for (const p of priority) {
  const found = byId.get(p.id);
  if (
    found?.space_key !== p.space_key ||
    found?.version_number !== p.version_number
  )
    throw Error("Unexpected collection scope");
  byId.delete(p.id);
}
const rest = [...byId.values()];
function save(file, rows) {
  fs.writeFileSync(join(root, file + ".new"), JSON.stringify(rows));
  fs.renameSync(join(root, file + ".new"), join(root, file));
}
save("inventory.json", [...priority, ...rest]);
const children = new Set();
for (const sig of ["SIGTERM", "SIGINT"])
  process.on(sig, () => {
    for (const c of children) c.kill(sig);
  });
function run(script, ...args) {
  return new Promise((resolve) => {
    const command = [
      process.execPath,
      join(__dirname, script + ".cjs"),
      ...args,
    ];
    if (script === "fetch-confluence-files")
      command.unshift("flock", "-n", "-F", join(root, "files.lock"));
    const child = spawn(command[0], command.slice(1), { stdio: "inherit" });
    children.add(child);
    child.on("exit", (code) => {
      children.delete(child);
      console.log(script, code === 0 ? "complete" : "paused");
      if (code !== 0) process.exitCode = 1;
      resolve();
    });
  });
}
const work = [
  run(
    "export-page-history",
    join(root, "inventory.json"),
    data,
    String(priority.length)
  ),
  run("export-jira-filters", data, root),
];
if (request) work.push(run("fetch-confluence-files", data, request));
Promise.all(work).catch(() => {
  process.exitCode = 1;
});
