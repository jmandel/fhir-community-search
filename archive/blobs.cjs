const { createHash } = require("node:crypto");
const { zstdCompressSync, zstdDecompressSync } = require("node:zlib");
function encode(data) {
  const hash = createHash("sha256").update(data).digest("hex");
  const packed = zstdCompressSync(data);
  return packed.length <= data.length * 0.95
    ? [hash, packed, "zstd"]
    : [hash, data, "identity"];
}
function decode(row) {
  const bytes = row.codec === "zstd" ? zstdDecompressSync(row.data) : row.data;
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256)
    throw Error("Invalid stored attachment");
  return bytes;
}
module.exports = { encode, decode };
