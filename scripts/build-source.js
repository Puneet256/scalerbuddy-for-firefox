"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { rootDir, distDir, getVersion, cleanMatching, formatBytes, listZipEntries } = require("./common");

const version = getVersion();

// AMO's source-code upload limit is 200 MB.
const MAX_BYTES = 200 * 1024 * 1024;

// Never let these into the source archive. Everything else in the repo is
// included (README, LICENSE, TERMS, scripts, tests, docs, manifest, icons, ...).
const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist"]);
const EXCLUDED_FILES = /^(\.env(\..*)?|secrets\.json|.*\.log|\.DS_Store|Thumbs\.db|Desktop\.ini)$/i;

function walk(dir, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      if (EXCLUDED_FILES.test(entry.name)) continue;
      out.push(full);
    }
  }
}

function relativePosix(full) {
  return path.relative(rootDir, full).split(path.sep).join("/");
}

// ---------------------------------------------------------------------------
// Minimal deterministic ZIP writer (stored + deflate). Timestamps are fixed so
// repeated builds of the same source produce byte-identical archives.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Fixed DOS timestamp 1980-01-01 00:00:00.
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
const UTF8_FLAG = 0x0800;

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract
    local.writeUInt16LE(UTF8_FLAG, 6); // general purpose flags
    local.writeUInt16LE(8, 8); // compression method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    localParts.push(local, nameBuf, deflated);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(8, 10); // compression method
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + deflated.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// Build the source archive
// ---------------------------------------------------------------------------

const versionedSource = path.join(distDir, `scalerbuddy-for-firefox-${version}-source.zip`);
const stableSource = path.join(distDir, "scalerbuddy-for-firefox-source.zip");

cleanMatching(distDir, /^scalerbuddy-for-firefox.*-source\.zip$/i);

console.log(`Building source archive v${version}...\n`);

const files = [];
walk(rootDir, files);
files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const entries = files.map((full) => ({ name: relativePosix(full), data: fs.readFileSync(full) }));
const zip = buildZip(entries);

if (zip.length >= MAX_BYTES) {
  throw new Error(`Source archive too large for AMO (${zip.length} bytes; limit is ${MAX_BYTES}).`);
}

fs.writeFileSync(versionedSource, zip);
fs.copyFileSync(versionedSource, stableSource);

// Sanity check: re-read the archive we just wrote and make sure nothing that
// must be excluded leaked in and everything reviewers need is present.
const names = listZipEntries(versionedSource).filter((n) => !n.endsWith("/"));
const leaked = names.filter(
  (n) =>
    n.startsWith(".git/") ||
    n.startsWith("node_modules/") ||
    n.startsWith("dist/") ||
    EXCLUDED_FILES.test(n.split("/").pop())
);
if (leaked.length) {
  throw new Error(`Excluded files leaked into the source archive: ${leaked.join(", ")}`);
}
const required = ["README.md", "LICENSE", "TERMS.md", "manifest.json", "package.json", "package-lock.json", "scripts/build-source.js"];
const missing = required.filter((n) => !names.includes(n));
if (missing.length) {
  throw new Error(`Required files missing from the source archive: ${missing.join(", ")}`);
}

const size = formatBytes(zip.length);
console.log(`Built source archive (${entries.length} files, ${size}):`);
console.log(`  ${versionedSource}`);
console.log(`  ${stableSource} (stable filename - upload this one to AMO / GitHub)`);
console.log("\nExcluded: .git/, node_modules/, dist/, .env*, secrets, logs. All other repo files included.");
console.log(`AMO limit check: ${zip.length} bytes < ${MAX_BYTES} bytes - OK`);
