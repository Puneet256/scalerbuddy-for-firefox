# ScalerBuddy for Firefox

**Unofficial third-party tool.** ScalerBuddy for Firefox is not affiliated with, endorsed by, or sponsored by Scaler / InterviewBit / Scaler Education Pvt. Ltd. It is also **not** affiliated with, a fork of, or a port of the **Scaler++** Chrome extension (all code here is original). Scaler and Scaler++ names belong to their respective owners and are used only to identify the service/browser context.

A Firefox / Zen browser extension that downloads Scaler recorded lectures and meetings **that you already have access to** as verified standard `.mp4` file(s) **with audio**, saved to `Downloads/Scaler/` on your PC.

It is purpose-built for Scaler and works on any Scaler page where a recording plays (including `/meetings/i/<slug>/archive`, where some DOM-based download buttons do not appear), because it captures HLS playlists at the network layer instead of looking for Scaler's player markup.

## Features

- Captures `.m3u8` playlists from any Scaler page or iframe (network-level `webRequest` capture + a `PerformanceObserver` fallback).
- **Multi-part lectures are merged when possible; otherwise each part is saved separately.** On class-session pages ("This topic is divided into multiple sessions", e.g. `/academy/mentee-dashboard/class/<id>/session?joinSession=1`) a small page-world hook reads all recording parts from Scaler's `recordingLinks` API response (or, as a fallback, from the rendered playlist's React props) without requiring you to press Play on each part. **Download MP4** downloads every part, picks the highest resolution common to all parts, and losslessly joins them into a single continuous standard MP4 with audio. If parts cannot be merged losslessly (different encodings or direct MP4 files), it saves each part as its own verified MP4 instead of failing. No new tab is opened.
- A floating **Download MP4** pill appears on the page once a stream (or a recording-part list) is detected. Clicking it starts the download immediately in the background. The toolbar popup also offers a **Download highest quality** button for the active Scaler tab.
- **No new tab is opened.** Downloading, progress, repacking and saving all run in the extension background page; the popup and page pill only display progress. You can close the popup while it runs.
- **Highest quality is selected automatically.** Captured playlists are checked for a master playlist, variants are sorted by bandwidth (highest first), and the highest-bandwidth variant is chosen (preferring variants that declare muxed audio). There is no quality picker in the normal flow.
- Downloads segments with 6 parallel workers, retries, and ordered assembly.
- Converts MPEG-TS HLS to MP4 using [mux.js](https://github.com/videojs/mux.js) (Apache-2.0), then losslessly repacks the fragments into a **standard non-fragmented MP4** (single `moov` with sample tables, one `mdat`, no re-encoding).
- Verifies completeness before saving: every playlist segment must succeed, both audio and video tracks must exist with samples and media fragments, no fragment may be empty or go backwards in time, and track durations must match the playlist and each other within tolerances that allow normal AAC priming/padding drift. If a check fails, nothing is saved and the reason is shown. A silent MP4 is never saved.
- Supports unencrypted HLS, already-fMP4 HLS (`#EXT-X-MAP` + `.m4s`), and standard AES-128 HLS whose key is delivered to your logged-in session (decrypted locally via WebCrypto). DRM (`SAMPLE-AES`, Widevine, FairPlay) is **rejected**, never bypassed.
- Saves to `Downloads/Scaler/<title> - <quality>.mp4` via `browser.downloads.download` with no save dialog.
- If the background fetch from the CDN fails (CORS / cookies / referer), requests are relayed through the open Scaler tab's content script.

## Important: why Firefox needs a signed `.xpi` (and what "no store listing" means)

Mozilla-branded release builds (regular **Firefox Release** and **Zen** by default) only allow **permanent** installation of extensions that have been digitally signed by Mozilla.

You do **not** need to publish this extension to the Mozilla Add-ons store for that. Mozilla offers **unlisted / self-distributed signing**: Mozilla signs the `.xpi` file, but it is **not listed** on addons.mozilla.org, does **not** appear in store search, and has **no public store listing page**. The maintainer uploads that signed `.xpi` to **GitHub Releases**, and you install it straight from there.

If you don't use a signed `.xpi`, Firefox only allows temporary loading (removed when you restart the browser), unless you use Firefox ESR / Developer Edition / Nightly with signature enforcement disabled.

## Download & Install

Pick **one** of the options below. Open the **[Releases](../../releases)** page of this repository.

### Option A — Signed `.xpi` (Recommended: permanent install in regular Firefox & Zen)

1. On the **Releases** page, download **`scalerbuddy-for-firefox.xpi`** (attached to the latest release).
2. In Firefox or Zen, go to `about:addons` → click the **gear icon** → **Install Add-on From File…** → select the `.xpi` file. (Dragging the `.xpi` file into an open Firefox/Zen window also works.)
3. Confirm **Add** when Firefox shows the permissions prompt. Pin **ScalerBuddy for Firefox** in the toolbar if you like (optional).

> If the maintainer has not attached a signed `.xpi` to a release yet, use Option B below.

### Option B — Temporary load via `about:debugging` (works in any Firefox/Zen, no signature needed)

1. Download **`scalerbuddy-for-firefox.zip`** from **Releases**. (You can also clone/download the repo, but note that GitHub's auto-generated *Source code (zip)* wraps files inside an extra `reponame-branch/` subfolder — open that inner folder so `manifest.json` is directly inside it.)
2. **Extract** the zip into a normal folder (for example `Documents\scalerbuddy`). Firefox cannot load a `.zip` directly; it needs the extracted `manifest.json`.
3. Open `about:debugging#/runtime/this-firefox`.
4. Click **Load Temporary Add-on…** and select `manifest.json` inside the extracted folder.
5. Pin the **ScalerBuddy for Firefox** toolbar icon (optional).

Temporary add-ons are removed when the browser closes. Repeat step 4 after restarting the browser. Also reload via **Reload** on the `about:debugging` page after replacing files with a newer version.

### Option C — Permanent unsigned install on Firefox ESR / Developer Edition / Nightly only

1. In `about:config`, accept the warning and set `xpinstall.signatures.required` to **`false`** (boolean).
2. Download `scalerbuddy-for-firefox.zip` and rename its extension from `.zip` to `.xpi` (an `.xpi` is just a zip file).
3. Go to `about:addons` → gear icon → **Install Add-on From File…** and select it.

> This preference is **ignored** on regular Firefox Release and default Zen builds; use Option A there.

## Use

1. Open the Scaler recording page while logged into your own Scaler account. For single-video pages (meetings/archive), **start playing the video** so its playlist is captured. For multi-part class-session pages, open the recording (e.g. via `joinSession=1`); the pill appears automatically with "`N` parts merged into one MP4" even before pressing Play on any part.
2. Either click the **Download MP4** pill in the bottom-right corner of the page, or click the extension icon and press **Download highest quality**.
3. The download runs in the background. No new tab opens; the pill and popup show live progress (including `Part 2/4`) and the final verified result. The popup can be closed while the download continues.
4. Keep the **Scaler tab** open until it finishes (the extension cancels a tab's download if the tab is closed, and the tab is also used as a fetch fallback). The file is saved to `Downloads/Scaler/<title> - <height>p.mp4`; if parts cannot be merged losslessly, they are saved as `Downloads/Scaler/<title> - Part 1 - <height>p.mp4`, `Part 2`, etc.

> **Signed URLs expire.** Scaler uses CloudFront/S3 signed URLs (`Key-Pair-Id`, `Policy`, `Signature`). Start the download soon after the playlist is captured. If you get an HTTP 403, go back to the Scaler tab, restart the recording, and click **Download MP4** again to capture fresh links. The extension always uses the most recently seen URL for a stream.

## Personal use, Scaler Terms & copyright notice

Full Terms of Use for the Extension are in [`TERMS.md`](TERMS.md). Please read this before using or sharing the extension:

- **Use only your own legitimate access.** Use ScalerBuddy only with your own Scaler account and only on recordings your account is authorized to view.
- **Scaler's Terms restrict downloading and sharing.** Scaler's Terms of Use (`https://scaler.com/terms`) grant a personal, non-commercial, revocable license and prohibit copying or downloading Scaler Content "unless InterviewBit specifically allows you to do so" and distributing it without authorization. The Terms explicitly state that Scaler may suspend or terminate your account and access to your Program for breaches of the Rules and Acceptable Usage Policy (and reserve non-refund of fees). Scaler's Terms also mention a "30-day notice to download videos" in certain circumstances and contemplate cases where InterviewBit allows downloading. **Check whether downloading a given recording is permitted by Scaler (for example, an official download option or written permission) and follow Scaler's terms.**
- **Never redistribute recordings.** Lecture recordings and course content remain copyrighted by Scaler / its licensors. Downloading for private offline viewing is different from sharing, uploading, or redistributing MP4 files — do not share downloaded recordings with others.
- **No paywall, login, or DRM bypass.** ScalerBuddy does not unlock paid content, guess or forge signed URLs, bypass login, or break DRM encryption. It reuses your existing browser session and stops with an error on HTTP 401/403. DRM-protected playlists (`SAMPLE-AES`, Widevine, FairPlay) are rejected.
- **Your responsibility.** You alone are responsible for complying with Scaler's Terms of Service, academic policies, and applicable law. This project is provided "as is" (see `LICENSE`), without warranty. The maintainer may modify, restrict, or remove public releases at any time (including in response to a request from rights holders).

## Privacy

- **No data collection or transmission to the developer.** There are no analytics, telemetry beacons, tracking scripts, or developer-run servers. `manifest.json` declares `data_collection_permissions.required: ["none"]`.
- All processing (playlist reading, segment downloading, AES-128 decryption with WebCrypto, remuxing, and verification) happens locally in your browser.
- The extension makes network requests **only** to Scaler and the stream/segment/key hosts needed to download the recording you clicked (manifest host permissions: `scaler.com`, `*.scaler.com`, `*.cloudfront.net`, `*.amazonaws.com`). Signed URLs and playlist contents are never sent anywhere else.
- `storage` permission is used for transient extension state (`browser.storage.session`); `tabs`, `webRequest`, and `downloads` are used to detect streams on your Scaler tabs, run downloads without opening tabs, and save MP4s to `Downloads/Scaler/`.

## Troubleshooting

- **"This extension has not been verified" / unsigned extension blocked when installing `.xpi`**: You are on regular Firefox Release or default Zen and trying to install an **unsigned** package permanently. Use **Option A** (Mozilla-signed `.xpi`), use **Option B** (`about:debugging` temporary load), or use Firefox ESR/Developer Edition/Nightly with Option C.
- **No stream captured**: Make sure the video actually started playing on the Scaler tab (multi-part class pages: open the recording modal once so the playlist renders), wait a couple of seconds, then reopen the popup / press *Refresh*. The Scaler tab must be the active tab when you click the toolbar icon.
- **"recording parts use different video/audio encodings and cannot be merged losslessly"**: The parts are encoded differently (for example different resolutions that could not be matched to a common quality), so they cannot be joined without re-encoding. Each part is saved as its own verified MP4 instead of producing a corrupt or low-quality merge.
- **"Part N/M · This URL is not a master or media HLS playlist"**: A `recordingLinks` entry did not return an HLS playlist or a verifiable direct MP4 file. The error shows HTTP status, Content-Type and a safe body sniff to help tell apart an expired signed URL/login page from a direct video file. Nothing is saved for that part.
- **"No audio track was found"**: The highest selected variant turned out to be video-only (the audio is in a separate `#EXT-X-MEDIA:TYPE=AUDIO` playlist, which this version does not merge). Muxed variants are preferred automatically when one exists; if every variant is video-only, nothing is saved instead of a silent MP4.
- **"This appears to be a live stream"**: The playlist has no `#EXT-X-ENDLIST`. Only recorded/VOD streams are supported.
- **"Could not read the playlist" / HTTP 403**: The signed URL likely expired; restart the recording on Scaler and click **Download MP4** again.
- **"Download failed" after closing the Scaler tab or browser**: Keep the Scaler tab open until the download finishes. If the browser suspends the extension's background page mid-download, click the pill's **Retry download** (or reopen the popup and retry) after refreshing the video.
- **"Completeness check failed"**: Not every segment was processed, or the assembled audio/video duration does not match the playlist (for example after a truncated or corrupt segment). The MP4 was not saved. Restart the recording on Scaler to refresh the signed links and download again.
- **Playback**: Output is a standard non-fragmented MP4 (H.264 + AAC) with correct sample tables, duration and edit lists. It plays and seeks reliably in VLC 3.0.16, MPV, modern browsers, Windows Media Player and most other players. In particular, it avoids VLC 3's fragmented-MP4 bugs where audio disappeared or video stalled until seeking.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Firefox Manifest V3 definition (`background.scripts`, host permissions, MAIN-world page hook, `gecko` ID, `data_collection_permissions`). |
| `background.js` | `webRequest` capture per tab, recording-part lists (`RECORDING_PARTS`), background download start/cancel/state, badge, messages to popup/pill. |
| `content/page-hook.js` | MAIN-world page helper: reads all recording parts from Scaler's `recordingLinks` fetch/XHR responses and (fallback) from `.vp-playlist-item` React props; reports them to `capture.js`. |
| `content/capture.js` | PerformanceObserver fallback capture, floating progress/download pill, part-list bridge, same-origin fetch relay (`FETCH_PROXY`). |
| `popup.html/css/js` | Toolbar popup showing the automatic highest-quality download control and live status for the active Scaler tab. |
| `downloader.html/css/js` | Optional standalone diagnostic page (not opened by the popup or pill); has a manual quality picker and the `autostart=1` hook. |
| `lib/download-engine.js` | Background download engine: highest-quality variant selection, common-quality selection across parts, 6-worker segment download, AES-128, mux/remux, multi-part merge with individual-part fallback, direct-MP4 handling, completeness verification, Blob save. |
| `lib/hls-parser.js` | Master/media M3U8 parser. |
| `lib/mp4-assembler.js` | Ordered fragment assembly: TS→fMP4 via mux.js, fMP4 pass-through, then lossless repack via `mp4-remux.js`. |
| `lib/mp4-remux.js` | Converts fragmented MP4 (init + moof/mdat fragments) into a standard non-fragmented MP4 with rebuilt sample tables; validates codec compatibility and concatenates multiple parts into one continuous timeline. |
| `lib/mux-mp4.min.js` | Unmodified official mux.js 6.3.0 mp4 build (`dist/mux-mp4.min.js` from npm package `mux.js@6.3.0`), Apache-2.0. License in `lib/mux.js.LICENSE.txt`. |
| `icons/` | Original extension icons. |
| `test/` | Node unit tests (not included in the extension package). |
| `scripts/` | Dependency-free Node scripts for `web-ext` lint, clean package builds, and AMO unlisted signing (not included in the extension package). |
| `docs/RELEASING.md` | Maintainer guide for publishing GitHub Releases (not included in the extension package). |
| `TERMS.md` | End-user Terms of Use for the Extension (not included in the extension package). |
| `LICENSE` | MIT license for this project's code + third-party mux.js notice. |

## Development

Requires Node.js (18+ recommended; tested on modern Node) and `npx` (used to run Mozilla's `web-ext` on demand — no `npm install` needed).

> **Windows PowerShell note:** on many Windows machines, PowerShell's default execution policy blocks `npm` (`npm.ps1 cannot be loaded`). Typing **`npm.cmd`** instead of `npm` always works without changing system settings (e.g. `npm.cmd test`). In Command Prompt (`cmd`), plain `npm` works directly.

```powershell
npm.cmd run check    # syntax-check all runtime JS files
npm.cmd test         # run all unit tests
npm.cmd run lint     # run Mozilla web-ext lint (expect 0 errors / 0 warnings)
npm.cmd run build    # build clean unsigned zip in dist/ (excludes test/, scripts/, docs/)
npm.cmd run sign     # build + sign UNLISTED .xpi via AMO (requires local WEB_EXT_API_KEY / WEB_EXT_API_SECRET env vars)
```

For maintainers publishing to GitHub Releases, see [`docs/RELEASING.md`](docs/RELEASING.md).

For a manual end-to-end check against a public HLS stream, open the optional standalone page as `downloader.html?url=<encoded master m3u8>&title=Test&autostart=1` from the extension (the `autostart=1` parameter immediately starts the preselected highest quality; hosts not covered by the manifest's host permissions need a Scaler tab open for the relay). Normal popup/pill usage never opens this page.

## How it works

1. `background.js` listens to `webRequest.onBeforeRequest` for `.m3u8` URLs on Scaler, CloudFront and S3 hosts, ignores requests from `moz-extension://` pages, and stores one candidate per origin+pathname (latest signed URL wins) per tab. Master playlists are sorted before media playlists and newest first within each kind. Entries are cleared when the tab navigates to a different path or closes.
2. Clicking the pill or the popup button sends `START_DOWNLOAD_FROM_TAB` / `START_DOWNLOAD` to the background. `background.js` picks the newest master playlist, passes the other captured playlists as fallbacks, creates an `AbortController`, publishes a `preparing` state and starts `ScalerEngine.download` in the background event page. No `tabs.create` or window is used.
3. The engine fetches the playlist (directly from the background, falling back to the Scaler tab's content script). If the first URL turns out to be a media playlist because of URL naming (for example a variant named `index.m3u8`), it checks the other captured playlists for a real master before settling for that single variant. From the master it sorts variants by bandwidth and selects the highest-bandwidth muxed variant (when a separate audio rendition is declared, variants declaring AAC audio are preferred; if none exist, the highest variant is tried and later checked for audio).
4. It downloads the media playlist segments in order with 6 look-ahead workers. AES-128 segments are decrypted with WebCrypto using keys fetched through your session.
5. MPEG-TS segments are fed through mux.js `Transmuxer` (flushed per segment, single init segment emitted first). Already-fMP4 segments are concatenated with their init segment. mux.js emits a separate `moof`/`mdat` pair for each track per segment; VLC 3.0.x can lose audio or stall on that layout. `lib/mp4-remux.js` therefore parses the init `moov` (codec config, track IDs, timescales) and every `moof`/`traf`/`trun`, then rebuilds a regular MP4: one `moov` with `stts`, `ctts`, `stss`, `stsc`, `stsz`, `stco`/`co64` and edit lists, followed by one interleaved `mdat`. The original H.264/AAC sample bytes are copied as-is (no re-encoding).
6. Before saving, the engine checks that all playlist segments were processed, the repacked file has non-empty video and audio tracks with media fragments, there are no empty fragments, and fragment timestamps do not go backwards. Each track's duration must match the summed playlist `#EXTINF` duration within `max(2 s, min(15 s, 0.005 × playlist duration))`, and audio-vs-video duration difference must not exceed `max(tolerance, 3 s)` (allowing normal AAC frame priming/padding drift). On success it reports a summary such as `656/656 segments · 2h 54m 57.7s · video + audio OK`; on failure it aborts without saving.
7. The standard MP4 parts are wrapped in a `Blob` (`video/mp4`), saved with `browser.downloads.download` into `Scaler/`, and the object URL stays alive until the download completes. Progress and completion/error states are pushed to the Scaler tab's pill (`DOWNLOAD_STATE`) and open extension pages (`DOWNLOAD_STATE_UPDATE`), and persisted in `storage.session` so reopening the popup shows the current status. While a download is active the background page also makes a lightweight `runtime.getPlatformInfo()` call every 20 s so the event page is not treated as idle and suspended during a slow fetch.

## License

- Original code in this repository is released under the **MIT License** (see [`LICENSE`](LICENSE)). Use of the Extension as an end user is also subject to [`TERMS.md`](TERMS.md).
- `lib/mux-mp4.min.js` is [mux.js](https://github.com/videojs/mux.js) 6.3.0 (mp4 build), licensed under **Apache-2.0**; full license text is included in `lib/mux.js.LICENSE.txt` and inside packaged builds.
- Contains no code from Scaler++ (whose repository has no open-source license).
