"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

// Files that belong in the git repository but NOT inside the extension package.
// LICENSE and lib/mux.js.LICENSE.txt are intentionally included for license compliance.
const ignoreFiles = [
  "test/**",
  "scripts/**",
  "docs/**",
  ".github/**",
  "dist/**",
  "node_modules/**",
  ".git/**",
  "package.json",
  "package-lock.json",
  ".gitignore",
  ".env",
  ".env.*",
  "README.md",
  "TERMS.md",
  "web-ext-config.*"
];

function readManifest() {
  const manifestPath = path.join(rootDir, "manifest.json");
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

function getVersion() {
  const version = String(readManifest().version || "");
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new Error(`Unexpected manifest version format: ${version}`);
  }
  return version;
}

function findNpxCli() {
  const candidates = [];
  if (process.env.npm_execpath) {
    candidates.push(path.join(path.dirname(process.env.npm_execpath), "npx-cli.js"));
  }
  candidates.push(path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"));
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "node_modules", "npm", "bin", "npx-cli.js"));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function runWebExt(subcommand, extraArgs, options = {}) {
  const args = [
    "--yes",
    "web-ext",
    subcommand,
    "--source-dir", rootDir,
    ...ignoreFiles.flatMap((pattern) => ["--ignore-files", pattern]),
    "--no-config-discovery",
    "--no-input",
    ...extraArgs
  ];

  const npxCli = findNpxCli();
  let result;
  if (npxCli) {
    // Run npx's CLI JS directly with node.exe and shell:false so libuv quotes
    // paths containing spaces (e.g. "Default Project") correctly on Windows.
    result = spawnSync(process.execPath, [npxCli, ...args], {
      cwd: rootDir,
      stdio: "inherit",
      shell: false,
      env: options.env ? { ...process.env, ...options.env } : process.env
    });
  } else {
    const quote = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
    const cmdline = [process.platform === "win32" ? "npx.cmd" : "npx", ...args.map(quote)].join(" ");
    result = spawnSync(cmdline, {
      cwd: rootDir,
      stdio: "inherit",
      shell: true,
      env: options.env ? { ...process.env, ...options.env } : process.env
    });
  }

  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

// Minimal ZIP central-directory reader used to verify built packages.
function listZipEntries(filePath) {
  const buf = fs.readFileSync(filePath);
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`Not a valid ZIP archive: ${filePath}`);

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const names = [];

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory in ${filePath}`);
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    names.push(buf.toString("utf8", offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function verifyExtensionZip(filePath) {
  // Ignore zero-length directory entries (trailing "/"); only check real files.
  const names = listZipEntries(filePath).filter((name) => !name.endsWith("/"));
  if (!names.includes("manifest.json")) {
    throw new Error(`manifest.json must be at the root of the package: ${filePath}`);
  }
  const forbidden = names.filter((name) =>
    name.startsWith("test/") ||
    name.startsWith("scripts/") ||
    name.startsWith("docs/") ||
    name.startsWith("dist/") ||
    name.startsWith(".git/") ||
    name === "package.json" ||
    name === "TERMS.md" ||
    name === "README.md"
  );
  if (forbidden.length) {
    throw new Error(`Unexpected non-runtime files in package: ${forbidden.join(", ")}`);
  }
  return names;
}

function cleanMatching(dir, regex) {
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (regex.test(entry) && fs.statSync(full).isFile()) {
      fs.rmSync(full, { force: true });
    }
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

module.exports = {
  rootDir,
  distDir,
  ignoreFiles,
  readManifest,
  getVersion,
  runWebExt,
  listZipEntries,
  verifyExtensionZip,
  cleanMatching,
  formatBytes
};
