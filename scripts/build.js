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

console.log(`Building unsigned extension package v${version}...\n`);
runWebExt("build", [
  "--artifacts-dir", distDir,
  "--filename", path.basename(versionedZip),
  "--overwrite-dest"
]);

const entries = verifyExtensionZip(versionedZip);
fs.copyFileSync(versionedZip, stableZip);

const size = formatBytes(fs.statSync(versionedZip).size);
console.log(`\nBuilt unsigned package (${entries.length} files, ${size}):`);
console.log(`  ${versionedZip}`);
console.log(`  ${stableZip} (stable filename for GitHub Releases "latest/download" links)`);
console.log("\nNote: this package is UNSIGNED.");
console.log("  - Regular Firefox / default Zen users can load it temporarily via about:debugging -> Load Temporary Add-on (extract first, pick manifest.json).");
console.log("  - Firefox ESR / Developer Edition / Nightly can install it permanently with xpinstall.signatures.required=false in about:config.");
console.log("  - For a permanent .xpi that installs on regular Firefox WITHOUT a Mozilla Add-ons store listing, run: " + (process.platform === "win32" ? "npm.cmd run sign" : "npm run sign"));
