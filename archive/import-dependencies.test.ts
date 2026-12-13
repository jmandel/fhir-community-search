import { expect, test } from "bun:test";
const { references } = require("./export-jira-filters.cjs");
const { pathFor } = require("./fetch-confluence-files.cjs");

test("numeric dependencies in macro queries", () => {
  expect(
    references('filter = 10 OR filter = "20" OR FILTER=30 OR filter=40')
  ).toEqual(["10", "20", "30", "40"]);
});
test("download requests are confined to a single version of the expected page attachment", () => {
  const item = {
    id: "10",
    key: "cf-att-10-v3",
    page: "123",
    version: 3,
    type: "image/png",
    size: 128,
  };
  const path = "/download/attachments/123/test.png?version=3";
  const row = {
    page_id: 123,
    version_number: 3,
    media_type: item.type,
    file_size: 128,
    download_path: path,
  };
  expect(pathFor(item, row)).toBe(path);
  for (const download_path of [
    "https://example.org" + path,
    path + "&version=4",
    path.replace("123", "124"),
    path.replace("=3", "=1"),
    "/login.action",
  ]) {
    expect(pathFor(item, { ...row, download_path })).toBeUndefined();
  }
  expect(pathFor({ ...item, key: "../file" }, row)).toBeUndefined();
});
const { versions, chains } = require("./history-batches.cjs");
const page = { id: 42, space_key: "FHIRI", version_number: 4 };
const body = (n: number) => ({
  type: "page",
  id: "42",
  space: { key: "FHIRI" },
  version: { number: n, when: "2026-01-01" },
  body: { storage: { value: "text" } },
});
test("a truncated expansion cannot mark older bodies missing", async () => {
  const rows: number[] = [];
  await chains(
    [page],
    async () => ({
      results: [
        { ...body(4), history: { previousVersion: { content: body(3) } } },
      ],
    }),
    (_: any, n: number) => rows.push(n)
  );
  expect(rows).toEqual([3]);
});
test("gaps are reported only after a complete, descending version list", async () => {
  const rows: number[] = [];
  const fetchPage = async (path: string) => {
    const start = Number(
      new URL(path, "https://example.org").searchParams.get("start")
    );
    const nums = start ? [2] : [4, 3];
    return {
      start,
      size: nums.length,
      results: nums.map((number) => ({ number, content: body(number) })),
      _links: start ? {} : { next: "ignored" },
    };
  };
  await versions(page, fetchPage, (_: any, n: number, r: any) =>
    rows.push(r ? n : -n)
  );
  expect(rows).toEqual([3, 2, -1]);
  await expect(
    versions(
      page,
      async () => ({
        start: 0,
        size: 1,
        results: [{ number: 3, content: body(2) }],
      }),
      () => {}
    )
  ).rejects.toThrow();
});

test("prioritized formats precede images and remaining downloads", () => {
  const { batches } = require("./fetch-confluence-files.cjs");
  const first = { priority: true },
    last = { priority: false };
  expect(batches([last, first], ["image"])).toEqual([
    ["sample", [first]],
    ["wanted", ["image"]],
    ["sample", [last]],
  ]);
});

test("large originals are transferred in bounded chunks and verified before storage", async () => {
  const { readBlob } = require("./fetch-confluence-files.cjs");
  const bytes = Buffer.alloc(2 ** 21 + 12, 7);
  bytes[2 ** 20] = 22;
  const handle = {
    evaluate: async (_: unknown, [start, end]: number[]) =>
      bytes.subarray(start, end).toString("base64"),
  };
  await expect(readBlob(handle, bytes.length + 1)).rejects.toThrow(
    "Transfer mismatch"
  );
  expect((await readBlob(handle, bytes.length)).equals(bytes)).toBe(true);
});

test("store compressed or original bytes under their original digest", () => {
  const { DatabaseSync } = require("node:sqlite");
  const { decode } = require("./blobs.cjs");
  const { recordTransfer } = require("./fetch-confluence-files.cjs");
  const db = new DatabaseSync(":memory:");
  db.exec(
    "create table attachment_blobs(sha256 text primary key,data blob,codec text);create table file_transfers(key,status,sha256,folder)"
  );
  const tiny = Buffer.from([1, 2, 3]),
    big = Buffer.alloc(1024, 17);
  for (const [i, bytes] of [tiny, big, big].entries())
    recordTransfer(db, String(i), 200, "sample", bytes);
  const rows = db
    .prepare("select * from attachment_blobs order by codec")
    .all();
  expect(rows.map((r: any) => r.codec)).toEqual(["identity", "zstd"]);
  expect(Buffer.from(decode(rows[0])).equals(tiny)).toBe(true);
  expect(Buffer.from(decode(rows[1])).equals(big)).toBe(true);
  expect(() => decode({ ...rows[0], data: big })).toThrow();
  db.close();
});
