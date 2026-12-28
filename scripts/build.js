"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  distDir,
  getVersion,
  runWebExt,
  verifyExtensionZip,
  cleanMatching,
  formatBytes
} = require("./common");

const version = getVersion();
const versionedZip = path.join(distDir, `scalerbuddy-for-firefox-${version}.zip`);
const stableZip = path.join(distDir, "scalerbuddy-for-firefox.zip");

cleanMatching(distDir, /^scalerbuddy-for-firefox.*\.zip$/i);

console.log(`Building extension package v${version}...\n`);
runWebExt("build", [
  "--artifacts-dir", distDir,
  "--filename", path.basename(versionedZip),
  "--overwrite-dest"
]);

const entries = verifyExtensionZip(versionedZip);
fs.copyFileSync(versionedZip, stableZip);

const size = formatBytes(fs.statSync(versionedZip).size);
console.log(`\nBuilt extension package (${entries.length} files, ${size}):`);
console.log(`  ${versionedZip}`);
console.log(`  ${stableZip} (stable filename for GitHub Releases "latest/download" links)`);
console.log("\nInstall via about:debugging -> Load Temporary Add-on... -> pick manifest.json (see README).");
