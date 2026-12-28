"use strict";

const { rootDir, runWebExt } = require("./common");

console.log("Running web-ext lint...\n");
runWebExt("lint", []);
console.log("\nweb-ext lint passed.");
