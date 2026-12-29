# Release Guide (Maintainer Only)

This guide is for the repo owner. Users only need the **Install** section in `README.md`.

Distribution model:
- **Public GitHub repository** for the source code (MIT license).
- **GitHub Releases** hosting a downloadable, clean extension zip.

## 1. Protect your private email before pushing (important)

By default, git stamps your global `user.email` (for example your personal Gmail) into every commit, and GitHub shows commit metadata publicly — email harvesters scrape public repos. The initial commit here uses a GitHub noreply address instead.

1. In GitHub → **Settings → Emails**, check **Keep my email addresses private** and copy the noreply address GitHub shows (looks like `12345678+your-username@users.noreply.github.com`).
2. Set it **only for this repository** (does not change your global git config) before pushing:
   ```powershell
   git config user.email "PASTE-YOUR-GITHUB-NOREPLY-EMAIL-HERE"
   git config user.name "Puneet"
   git commit --amend --reset-author --no-edit
   ```

## 2. Push to GitHub

The local repo already tracks `origin` (`https://github.com/Puneet256/scalerbuddy-for-firefox.git`), so publishing updates is just:

```powershell
git add -A
git commit -m "Describe your change"
git push
```

To recreate the remote from scratch:

1. On GitHub, **+ → New repository**, name it `scalerbuddy-for-firefox`, visibility **Public**.
2. Leave "Add a README", "Add .gitignore" and "Choose a license" all **unchecked** — this repo already has them locally.
3. ```powershell
   git remote add origin https://github.com/Puneet256/scalerbuddy-for-firefox.git
   git branch -M main
   git push -u origin main
   ```

Suggested repo settings: **About → Description:** `Unofficial Firefox extension to save accessible Scaler lecture recordings as verified MP4 files with audio. Not affiliated with Scaler.` Topics: `firefox-extension`, `webextension`, `unofficial` (avoid tags implying official Scaler endorsement).

## 3. Build the release files

Requires Node.js 20+ and internet access once (`npm.cmd ci` installs the pinned `web-ext@10.10.0` from npm; no `npx` on demand any more).

```powershell
npm.cmd run release
```

`npm.cmd run release` runs syntax checks, all unit tests, then builds the add-on package and the AMO source archive. Output in `dist/`:

- `dist/scalerbuddy-for-firefox-1.0.0.zip` and `dist/scalerbuddy-for-firefox-1.0.0.xpi` (versioned add-on package)
- `dist/scalerbuddy-for-firefox.zip` and `dist/scalerbuddy-for-firefox.xpi` (stable filenames — upload these)
- `dist/scalerbuddy-for-firefox-1.0.0-source.zip` and `dist/scalerbuddy-for-firefox-source.zip` (source archive — upload the stable-named one to AMO and GitHub)

The `.xpi` is the same ZIP payload under the extension Firefox's ESR / Developer Edition / Nightly install flow expects (it is not Mozilla-signed; regular Firefox/Zen still require the `about:debugging` temporary method — see README).

The zip contains **only** runtime extension files plus `LICENSE` and `lib/mux.js.LICENSE.txt`. `test/`, `scripts/`, `docs/`, `.git*`, `package.json`, `README.md` and `TERMS.md` are excluded, and `manifest.json` sits at the zip root (verified automatically by the build script).

## 4. Create the GitHub Release and upload the file

### Option A — GitHub website (simplest)

1. Repo → **Releases → Draft a new release**.
2. In **Choose a tag**, type `v1.0.0` and select **Create new tag: `v1.0.0` on publish** (the tag should point at the `main` branch you just pushed).
3. Release title: `ScalerBuddy for Firefox v1.0.0`.
4. Leave **Set as a pre-release** unchecked so `releases/latest/...` links point to it.
5. Upload `dist/scalerbuddy-for-firefox.zip` **and** `dist/scalerbuddy-for-firefox.xpi` as release assets. Also upload `dist/scalerbuddy-for-firefox-source.zip` (the public source archive, the same file that goes to AMO) so the release ships its own source.
6. Add short release notes: what's in this version, known limits, and a reminder that this is an unofficial project for personal offline use where permitted by Scaler.
7. **Publish release**.

### Option B — GitHub CLI (`gh`), if installed

`gh` is not preinstalled on Windows; install it with `winget install GitHub.cli` (then `gh auth login`) if you prefer the CLI:

```powershell
gh release create v1.0.0 `
  "dist/scalerbuddy-for-firefox.zip" `
  "dist/scalerbuddy-for-firefox.xpi" `
  "dist/scalerbuddy-for-firefox-source.zip" `
  --title "ScalerBuddy for Firefox v1.0.0" `
  --notes "Initial public release of ScalerBuddy for Firefox. Unofficial project; not affiliated with Scaler. Use only for content you have legitimate access to, in compliance with Scaler's terms, and do not redistribute recordings."
```

## 5. Your permanent download link

Because the uploaded filenames are always `scalerbuddy-for-firefox.zip`, `scalerbuddy-for-firefox.xpi` and `scalerbuddy-for-firefox-source.zip`, GitHub's `releases/latest/download/` URL stays valid forever without editing it after each release:

```text
https://github.com/Puneet256/scalerbuddy-for-firefox/releases/latest/download/scalerbuddy-for-firefox.zip
https://github.com/Puneet256/scalerbuddy-for-firefox/releases/latest/download/scalerbuddy-for-firefox.xpi
https://github.com/Puneet256/scalerbuddy-for-firefox/releases/latest/download/scalerbuddy-for-firefox-source.zip
```

Human-readable Releases page (good to share alongside it — it shows version notes and disclaimers):

```text
https://github.com/Puneet256/scalerbuddy-for-firefox/releases
```

Tell people to **extract** the zip after downloading, then load `manifest.json` via `about:debugging` (temporary add-ons unload when the browser closes). The clickable relative links in `README.md` work automatically on GitHub under any username or repo name.

## 6. Releasing an update later

1. Make and test your changes.
2. Update `version` in **both** `manifest.json` and `package.json` (e.g. `1.0.0` → `1.0.1`). Keep them in sync — `manifest.json` is what Firefox and `web-ext` read; `package.json` is what npm scripts read.
3. ```powershell
   git add -A
   git commit -m "Release v1.0.1"
   git push
   npm.cmd run release
   ```
4. Create tag + GitHub Release `v1.0.1` and upload the new `dist/scalerbuddy-for-firefox.zip`, `dist/scalerbuddy-for-firefox.xpi` and `dist/scalerbuddy-for-firefox-source.zip`.

## 7. Handling ToS / complaint risk calmly

- Keep the "not affiliated with Scaler" notice in `README.md` and the repo description intact. It doesn't create permission from Scaler, but it prevents the repo from misrepresenting affiliation or encouraging piracy.
- Never upload lecture recordings, screenshots showing other students' personal data, signed stream URLs, or session cookies to the repository or issues.
- If Scaler (or GitHub via a trademark/DMCA complaint) contacts you asking for removal, the low-risk response is to comply — make the repository private or delete the releases. On GitHub you control this directly: **Settings → Danger Zone → Change repository visibility** (or delete a release in a few clicks) without losing your local code.
