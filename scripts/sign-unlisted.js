"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  distDir,
  getVersion,
  readManifest,
  runWebExt,
  verifyExtensionZip,
  cleanMatching,
  formatBytes
} = require("./common");

const apiKey = process.env.WEB_EXT_API_KEY || process.env.AMO_JWT_ISSUER;
const apiSecret = process.env.WEB_EXT_API_SECRET || process.env.AMO_JWT_SECRET;
const skipIfMissing = process.argv.includes("--if-present");

if (!apiKey || !apiSecret) {
  console.log("AMO API credentials are not set in this shell session, so nothing was signed.\n");
  console.log("What this does (and does NOT do):");
  console.log('  - Runs web-ext sign with --channel unlisted ("self-distributed" / unlisted signing).');
  console.log("  - Your extension will NOT be listed in the Mozilla Add-ons store, will NOT appear in AMO search,");
  console.log("    and will NOT have a public store listing page. Mozilla only digitally signs the .xpi file,");
  console.log("    and you upload that signed file to GitHub Releases yourself.");
  console.log("  - A signed .xpi installs permanently in regular Firefox and Zen.\n");
  console.log("Setup (one time, free AMO developer account, no store listing):");
  console.log("  1. Log in at https://addons.mozilla.org/ and generate API credentials at:");
  console.log("     https://addons.mozilla.org/developers/addon/api/key/");
  console.log("  2. In PowerShell, for your current terminal session only:");
  console.log('       $env:WEB_EXT_API_KEY = "your-jwt-issuer"');
  console.log('       $env:WEB_EXT_API_SECRET = "your-jwt-secret"');
  console.log("  3. Run: " + (process.platform === "win32" ? "npm.cmd run sign" : "npm run sign") + "   (use npm.cmd in Windows PowerShell if npm.ps1 is blocked)");
  console.log("  Never commit your API secret to git.\n");
  process.exit(skipIfMissing ? 0 : 1);
}

const manifest = readManifest();
if (!manifest.browser_specific_settings || !manifest.browser_specific_settings.gecko || !manifest.browser_specific_settings.gecko.id) {
  console.error("manifest.json must define browser_specific_settings.gecko.id for AMO signing.");
  process.exit(1);
}

const version = getVersion();
const signedDir = path.join(distDir, "signed");
cleanMatching(signedDir, /\.xpi$/i);
cleanMatching(distDir, /^scalerbuddy-for-firefox.*\.xpi$/i);

console.log(`Submitting v${version} to AMO for UNLISTED (self-distributed) signing...`);
console.log("(No store listing will be created. Keep the terminal open while Mozilla signs it.)\n");

runWebExt("sign", [
  "--artifacts-dir", signedDir,
  "--channel", "unlisted",
  "--no-input",
  "--timeout", "900000",
  "--approval-timeout", "900000"
], {
  env: {
    WEB_EXT_API_KEY: apiKey,
    WEB_EXT_API_SECRET: apiSecret
  }
});

if (!fs.existsSync(signedDir)) {
  console.error(`Signing finished but ${signedDir} was not created.`);
  process.exit(1);
}

const candidates = fs.readdirSync(signedDir)
  .filter((name) => name.toLowerCase().endsWith(".xpi"))
  .map((name) => path.join(signedDir, name))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

if (!candidates.length) {
  console.error(`No .xpi file was produced in ${signedDir}.`);
  console.error("If Mozilla flagged the upload for manual review, check your AMO email / add-on status and re-run npm run sign once approved.");
  process.exit(1);
}

const producedXpi = candidates[0];
const versionedXpi = path.join(distDir, `scalerbuddy-for-firefox-${version}.xpi`);
const stableXpi = path.join(distDir, "scalerbuddy-for-firefox.xpi");

verifyExtensionZip(producedXpi);
fs.copyFileSync(producedXpi, versionedXpi);
fs.copyFileSync(producedXpi, stableXpi);

const size = formatBytes(fs.statSync(versionedXpi).size);
console.log(`\nSigned .xpi ready (${size}):`);
console.log(`  ${versionedXpi}`);
console.log(`  ${stableXpi} (upload this one to GitHub Releases as your primary download)`);
console.log("\nAnyone on regular Firefox or Zen can install it permanently via:");
console.log("  about:addons -> gear icon -> Install Add-on From File... -> select scalerbuddy-for-firefox.xpi");
console.log("Also upload the unsigned .zip from `" + (process.platform === "win32" ? "npm.cmd" : "npm") + " run build` as a secondary asset for source review / about:debugging users.");
