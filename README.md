# ScalerBuddy for Firefox

ScalerBuddy for Firefox is a browser extension for Firefox and Zen that downloads recorded Scaler lectures and meetings you already have access to as verified standard `.mp4` file(s) **with audio**, saved to `Downloads/Scaler/` on your PC.

It works on any Scaler page where a recording plays — class sessions with multiple parts, meetings (`/meetings/i/<slug>/archive`), and players running inside iframes — because it captures HLS playlists at the network layer instead of depending on Scaler's player markup.

**Features at a glance:**

- **Highest quality automatically** — master playlists are detected and the highest-bandwidth variant with audio is selected. No quality picker in the normal flow.
- **Multi-part lectures merged into one file** — parts are joined losslessly into a single continuous MP4 when they share a common quality; otherwise each part is saved as its own verified MP4. No new tab is opened.
- **Verified before saving** — a file is only written if every segment succeeded and both audio and video durations match the playlist within tolerance. A silent, incomplete, or invalid MP4 is never saved.
- **No data collection** — everything runs locally in your browser; nothing is sent to the developer.

## Install

1. Download **`scalerbuddy-for-firefox.zip`** from the [Releases](../../releases) page (or clone this repository).
2. **Extract** the zip into a normal folder, for example `Documents\scalerbuddy`. Firefox loads extensions from an extracted folder, not from inside the zip — `manifest.json` must be directly inside the folder you pick.
3. Open `about:debugging#/runtime/this-firefox` and click **Load Temporary Add-on…**.
4. Select `manifest.json` inside the extracted folder, then pin **ScalerBuddy for Firefox** in the toolbar (optional).

Temporary add-ons are removed when the browser closes. Repeat step 3 after restarting the browser. To update, replace the files with the newer version and click **Reload** on the `about:debugging` page.

### Permanent install on Firefox ESR / Developer Edition / Nightly

Release builds of Firefox and Zen only accept Mozilla-signed extensions, so the steps above are the way to go there. On **Firefox ESR, Developer Edition, or Nightly** you can instead install the provided `scalerbuddy-for-firefox.xpi` permanently (it is the same package under the `.xpi` extension and is **not** Mozilla-signed):

1. In `about:config`, accept the warning and set `xpinstall.signatures.required` to **`false`** (boolean).
2. Go to `about:addons` → click the **gear icon** → **Install Add-on From File…** and select `scalerbuddy-for-firefox.xpi`.

Regular Firefox Release and default Zen will refuse unsigned add-ons — use the temporary `about:debugging` method there.

## Use

1. Open the Scaler recording page while logged into your own Scaler account.
   - Single-video pages (meetings/archive): **start playing the video** so its playlist is captured.
   - Multi-part class-session pages (`/academy/mentee-dashboard/class/<id>/session?joinSession=1`): open the recording once; all parts are detected automatically and the pill appears with "`N` parts merged into one MP4" even before you press Play.
2. Click the **Download MP4** pill in the bottom-right corner of the page, or open the toolbar popup and press **Download highest quality**.
3. The download runs in the background (no new tab). The pill and popup show live progress (`Part 2/4`, segments, bytes) and the final verified result. You can close the popup while it runs.
4. Keep the **Scaler tab open** until it finishes — the extension cancels a tab's download if the tab is closed, and the tab doubles as a fetch fallback.

Files are saved to `Downloads/Scaler/<title> - <height>p.mp4`, or `Downloads/Scaler/<title> - Part 1 - <height>p.mp4`, `Part 2`, … when parts cannot be merged losslessly.

> **Signed URLs expire quickly.** Scaler delivers recordings through CloudFront/S3 signed URLs. Start the download soon after the playlist is captured. If you get an HTTP 403, go back to the Scaler tab, restart the recording, and click **Download MP4** again to capture fresh links.

## Technical details

### How it works

1. `background.js` listens to `webRequest.onBeforeRequest` for `.m3u8` URLs on Scaler, CloudFront and S3 hosts and stores one candidate per path per tab (newest wins; master playlists are sorted first). A `PerformanceObserver` in `content/capture.js` acts as a fallback, and `content/page-hook.js` reads multi-part `recordingLinks` from Scaler's own fetch/XHR responses — so all parts are found without clicking Play on each one.
2. Clicking the pill or popup button sends `START_DOWNLOAD` / `START_DOWNLOAD_FROM_TAB` to the background page, which starts `ScalerEngine.download`. Nothing is opened in a new tab or window.
3. The engine fetches the playlist (directly, falling back to the Scaler tab's content script), selects the highest-bandwidth variant that declares muxed AAC audio, and downloads media segments in order with 6 parallel workers plus retries. Standard AES-128 segments are decrypted locally with WebCrypto using the keys your session can already fetch; DRM (`SAMPLE-AES`, Widevine, FairPlay) is rejected, never bypassed.
4. MPEG-TS segments are transmuxed with [mux.js](https://github.com/videojs/mux.js), then `lib/mp4-remux.js` rebuilds a regular **non-fragmented MP4** — one `moov` with complete sample tables (`stts`, `ctts`, `stss`, `stsc`, `stsz`, `stco`/`co64`, edit lists) and one interleaved `mdat`. Sample bytes are copied as-is; there is no re-encoding. This layout plays and seeks reliably in VLC 3.0.16, MPV, browsers and Windows Media Player (avoiding VLC 3's fragmented-MP4 audio-loss bugs).
5. **Completeness verification** runs before saving: all segments processed, non-empty audio and video tracks, no empty or backwards-running fragments, each track's duration within `max(2 s, min(15 s, 0.5% of playlist duration))` of the playlist, and audio-vs-video difference within `max(tolerance, 3 s)` (normal AAC priming/padding drift). On success you get a summary like `656/656 segments · 2h 54m 57.7s · video + audio OK`; on failure nothing is saved and the reason is shown.
6. The verified MP4 is wrapped in a `Blob` and saved with `browser.downloads.download` — no save dialog. Progress is pushed to the page pill and popup and kept in `storage.session`, and a lightweight keep-alive runs during long downloads so the background event page is not suspended mid-fetch.

### Repository layout

| Path | Purpose |
| --- | --- |
| `manifest.json` | Firefox MV3 manifest: background scripts, host permissions, MAIN-world page hook, `gecko` ID. |
| `background.js` | Stream capture per tab, recording-part lists, download start/cancel/state, messaging. |
| `content/page-hook.js` | MAIN-world helper reading `recordingLinks` from Scaler's API responses (fetch/XHR) with a React-props DOM fallback. |
| `content/capture.js` | `PerformanceObserver` fallback capture, floating Download MP4 pill, same-origin fetch relay. |
| `popup.*` | Toolbar popup: automatic highest-quality download control and live status. |
| `downloader.*` | Optional standalone diagnostic page (manual quality picker, `autostart=1`); never opened in normal use. |
| `lib/` | Download engine, HLS parser, MP4 assembler/remuxer, mux.js. |
| `test/` | Node unit tests (36 tests). |
| `scripts/` | Dependency-free Node helpers for linting and packaging. |
| `docs/RELEASING.md` | Maintainer guide for publishing releases. |

### Development

Requires Node.js (18+ recommended). No `npm install` needed — `npx` fetches Mozilla's `web-ext` on demand.

```powershell
npm.cmd run check    # syntax-check all runtime and script files
npm.cmd test         # run all unit tests
npm.cmd run lint     # web-ext lint (0 errors / 0 warnings)
npm.cmd run build    # build a clean extension zip in dist/
```

> **Windows PowerShell note:** type `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1` (its default execution policy). In Command Prompt, plain `npm` works.

`npm run build` produces `dist/scalerbuddy-for-firefox-<version>.zip` plus a copy named `dist/scalerbuddy-for-firefox.zip` (stable filename for GitHub Releases). The package contains only runtime files plus `LICENSE` and `lib/mux.js.LICENSE.txt` — `test/`, `scripts/`, `docs/` and repo files are excluded, and `manifest.json` sits at the zip root. `npm run release` chains `check`, `test` and `build`.

## Disclaimer, personal use and privacy

**Not affiliated with Scaler.** ScalerBuddy for Firefox is an independent, unofficial project. It is not affiliated with, endorsed by, or sponsored by Scaler / Scaler Education Pvt. Ltd. / InterviewBit or by Mozilla or Google. The Scaler name belongs to its owners and is used only to identify the service the extension works with. Full terms of use are in [`TERMS.md`](TERMS.md).

**Use only your own legitimate access.** Use the extension with your own Scaler account and only on recordings your account is authorized to view.

**No paywall, login, or DRM bypass.** The extension does not unlock paid content, guess or forge URLs, or break DRM. It reuses your existing browser session, stops with a clear error on HTTP 401/403, and rejects DRM-protected playlists.

**Your responsibility.** You alone are responsible for complying with Scaler's terms, academic policies, and applicable law. The software is provided "as is" (see `LICENSE`), without warranty, and releases may be updated, restricted, or removed at any time.

**Privacy — no data collection.** There are no analytics, telemetry, tracking scripts, or developer-run servers; `manifest.json` declares `data_collection_permissions.required: ["none"]`. The extension's only network requests go to Scaler pages/APIs and the recording's own CDN hosts (manifest host permissions: `scaler.com`, `*.scaler.com`, `*.cloudfront.net`, `*.amazonaws.com`) to fetch the stream you asked to download. Stream URLs, titles, and playlist contents are never sent anywhere else. The `storage` permission holds only transient download state in `storage.session`; `tabs`, `webRequest`, and `downloads` are used to detect streams, run downloads in the background, and save MP4s.

## License

- Original code in this repository is released under the **MIT License** — see [`LICENSE`](LICENSE).
- `lib/mux-mp4.min.js` is the unmodified official mux.js 6.3.0 mp4 build (`dist/mux-mp4.min.js` from npm package `mux.js@6.3.0`), licensed under **Apache-2.0**; the full license text is in `lib/mux.js.LICENSE.txt` and the license header is retained inside the file itself.
