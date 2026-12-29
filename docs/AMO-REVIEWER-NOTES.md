# Notes for AMO reviewers — ScalerBuddy for Firefox 1.0.0

Paste this text into **Notes for Reviewers** on addons.mozilla.org when you submit the add-on and upload its source code. The source archive to upload is `dist/scalerbuddy-for-firefox-1.0.0-source.zip`.

## What this add-on does

ScalerBuddy for Firefox is an unofficial, personal-use extension for Firefox/Zen that downloads recorded Scaler lecture recordings and meetings the user already has access to, as verified MP4 file(s) with audio, saved to `Downloads/Scaler/`. It listens for HLS playlists on Scaler/CloudFront/S3 hosts, downloads segments with retries, decrypts standard AES-128 with WebCrypto using the user's own session, transmuxes MPEG-TS segments to MP4 with mux.js, and writes the file only after verifying audio/video completeness and duration tolerances. It does not bypass paywalls, login, or DRM, and collects no data (`data_collection_permissions.required: ["none"]`).

## No machine-generated first-party code

All first-party JavaScript, HTML and CSS files are hand-written source and are shipped unmodified in the add-on. There is no bundler, transpiler, minifier, template engine or code-generation step for first-party code — the packaged files are plain copies of the repository files.

## Build instructions (reproduces the submitted package exactly)

Build environment used: **Windows 11 Home x64 (10.0.26300), Node.js 24.14.1, npm 11.11.0, web-ext 10.10.0**. This differs from the default reviewer environment (Ubuntu 24.04.4 LTS ARM64, Node 24.14.0, npm 11.9.0) only in OS/architecture and patch versions; the build has no native modules and no OS-specific steps.

1. Install Node.js >= 20 from <https://nodejs.org/> (24.x LTS recommended; npm is bundled).
2. Extract the source archive (`scalerbuddy-for-firefox-1.0.0-source.zip`).
3. `npm ci` — installs the pinned devDependency `web-ext@10.10.0` from the public npm registry using the committed `package-lock.json`.
4. `npm run build` — packages the add-on.

Expected output: `dist/scalerbuddy-for-firefox-1.0.0.zip` and `dist/scalerbuddy-for-firefox-1.0.0.xpi` (plus stable-named copies). Unpacking either yields 21 files with `manifest.json` at the root, byte-identical to the submitted add-on (the signed `.xpi` differs only by AMO's signature). Optional verification: `npm test` (36 unit tests) and `npm run lint` (web-ext lint, 0 errors / 0 warnings / 0 notices).

## Third-party library used

- **mux.js 6.3.0** (Apache-2.0) — the single minified file `lib/mux-mp4.min.js`, used as-is and never modified.
  - Original copy from the official npm package (file `package/dist/mux-mp4.min.js`): <https://registry.npmjs.org/mux.js/-/mux.js-6.3.0.tgz> (npm page: <https://www.npmjs.com/package/mux.js/v/6.3.0>)
  - Readable source code, release tag `v6.3.0`, commit `6dd806f30a5db8eb9fa2c7325f6f9fada1f4f241`: <https://github.com/videojs/mux.js/tree/v6.3.0>
  - SHA-256 of the shipped file: `2C01F04954BF67CFA0BF2294FF82E34DF8F9749958A0FE5E5782E46F8BE71E87` — byte-identical to `dist/mux-mp4.min.js` in the official `mux.js@6.3.0` npm package.

No other third-party code is bundled. `web-ext@10.10.0` is a build-time tool only and is not part of the add-on package.

## Permissions

`webRequest` (detect `.m3u8` playlists on Scaler/CloudFront/S3), `storage` (transient download state in `storage.session` only), `downloads` (save the verified MP4), `tabs` (identify the source tab), plus host permissions for `scaler.com`, `*.scaler.com`, `*.cloudfront.net`, `*.amazonaws.com`. All requests go to the user's own Scaler session and the recording's own CDN; no developer-run servers or telemetry.
