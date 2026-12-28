# Publishing & Release Guide (Maintainer Only)

This guide is for **you (the repo owner)**. Users only need the **Download & Install** section in `README.md`.

Your distribution model:
- **Public GitHub repository** holding the source code (MIT license).
- **GitHub Releases** hosting downloadable extension files.
- **No Mozilla Add-ons (AMO) store listing.** Your extension will never appear in AMO search, categories, or a public store listing page.

> **Important fact about Firefox:** regular Firefox Release (and default Zen) refuse to permanently install an *unsigned* extension. So if you want other people to install from a GitHub download link permanently in regular Firefox, you should attach a **Mozilla-signed `.xpi`** produced by AMO's **unlisted (self-distributed)** signing channel. That signs the `.xpi` file only â€” it does **not** create a store listing. You also upload the unsigned `.zip` for people who want to inspect source, load temporarily via `about:debugging`, or use Firefox ESR/Developer Edition.

---

## 1. Create the public GitHub repository

This folder is already initialized as a local git repository with an initial commit on branch `main`.

### Protect your private email before pushing (important)

By default, git stamps your global `user.email` (for example your personal Gmail) into every commit, and GitHub displays commit metadata publicly â€” email harvesters scrape public repos. To keep your real email private on a public repo:

1. In GitHub â†’ **Settings â†’ Emails**, check **Keep my email addresses private** and copy the noreply address GitHub shows you (looks like `12345678+your-username@users.noreply.github.com`).
2. To avoid putting your personal Gmail into the initial commit, this initial commit was made with a placeholder noreply address (`puneet@users.noreply.github.com`). Replace it with your real GitHub noreply address so commits link to your profile, and re-stamp the initial commit **before** pushing (safe because nothing is pushed yet):
   ```powershell
   git config user.email "PASTE-YOUR-GITHUB-NOREPLY-EMAIL-HERE"
   git config user.name "Puneet"
   git commit --amend --reset-author --no-edit
   ```

### Push to GitHub

1. On GitHub, click **+ â†’ New repository**.
2. Repository name suggestion: **`scalerbuddy-for-firefox`** (this repo slug only affects URLs; the extension's display name is `ScalerBuddy for Firefox` from `manifest.json`).
3. Set visibility to **Public**.
4. **Leave "Add a README", "Add .gitignore", and "Choose a license" all unchecked** â€” this repo already has all of those locally, and adding them on GitHub first would cause a merge conflict on your first push.
5. Click **Create repository**.
6. In PowerShell inside this folder, run (replace `<your-username>` and the repo name if different):

```powershell
git remote add origin https://github.com/<your-username>/scalerbuddy-for-firefox.git
git branch -M main
git push -u origin main
```

Suggested GitHub repo settings after pushing:
- **About â†’ Description:** `Unofficial Firefox extension to save accessible Scaler lecture recordings as verified MP4 files with audio. Not affiliated with Scaler.`
- **Topics (optional):** `firefox-extension`, `webextension`, `unofficial` (avoid tags that imply official Scaler endorsement).
- Consider turning off **Wiki** and **Projects** if you don't plan to use them (Settings â†’ General â†’ Features).

## 2. Build the release files

Requires Node.js and internet access (the scripts run Mozilla's `web-ext` via `npx --yes web-ext` and cache it automatically).

> **PowerShell note:** the commands below use `npm.cmd` because Windows PowerShell's default execution policy blocks `npm.ps1` (bare `npm`). In Command Prompt (`cmd`) plain `npm` also works.

### Build the clean unsigned package

```powershell
npm.cmd run release
```

`npm.cmd run release` runs syntax checks (`npm.cmd run check`), all unit tests (`npm.cmd test`), and then builds (`npm.cmd run build`). Output in `dist/`:

- `dist/scalerbuddy-for-firefox-1.0.0.zip` (versioned)
- `dist/scalerbuddy-for-firefox.zip` (stable filename â€” upload this to GitHub Releases)

The packaged zip contains **only** runtime extension files plus `LICENSE` and `lib/mux.js.LICENSE.txt` â€” `test/`, `scripts/`, `docs/`, `.git/`, `.gitignore`, `package.json`, and `README.md` are excluded.

### Build the Mozilla-signed `.xpi` (recommended primary download for regular Firefox)

1. Create/log in to a free Mozilla Add-ons account at `https://addons.mozilla.org/`.
2. Open `https://addons.mozilla.org/developers/addon/api/key/` and accept the Firefox Add-on Distribution Agreement to generate an API key/secret. (Accepting that agreement to get API keys does **not** list anything in the store.)
3. In PowerShell, set the credentials **for your current terminal session only** (never put them in files committed to git):

```powershell
$env:WEB_EXT_API_KEY = "paste-your-jwt-issuer-here"
$env:WEB_EXT_API_SECRET = "paste-your-jwt-secret-here"
npm.cmd run sign
```

4. `npm.cmd run sign` runs `web-ext sign --channel unlisted` with those environment variables (the secret is never placed on the command line).
   - Normally signing completes in under a minute and writes to `dist/signed/`.
   - Occasionally AMO's automated checks flag an add-on for manual review even on the `unlisted` channel; `web-ext` waits up to 15 minutes, and if it times out you can check status on AMO or your AMO email and run `npm.cmd run sign` again once approved. Our `gecko.id` (`scalerbuddy-firefox@local`) and version are tracked under **your** AMO account.

Output after signing:
- `dist/scalerbuddy-for-firefox-1.0.0.xpi` (versioned)
- `dist/scalerbuddy-for-firefox.xpi` (**stable filename â€” upload this to GitHub Releases as your primary download**)

**Two rules to remember for future AMO signings:**
1. Always sign with the **same AMO account** and **never change `browser_specific_settings.gecko.id`** (`scalerbuddy-firefox@local`) once users have installed a signed build. AMO permanently binds that ID to your account; changing either breaks updates/installs for existing users.
2. **Bump `version`** (e.g. `1.0.0` â†’ `1.0.1`) in **both** `manifest.json` and `package.json` before signing a new release. AMO rejects uploading a version number that already exists for that add-on ID.

## 3. Create the GitHub Release and upload files

### Option A â€” GitHub website (simplest)

1. Go to your repo â†’ **Releases â†’ Draft a new release**.
2. Choose tag **`v1.0.0`** (or click "Create new tag `v1.0.0` on publish" from the `main` branch).
3. Release title: **`ScalerBuddy for Firefox v1.0.0`**.
4. Leave **Set as a pre-release** and **Set as the latest release** settings sensible: keep pre-release **unchecked** so `releases/latest/...` links point to it.
5. In **Attach binaries by dropping them here or selecting them**, upload:
   - `dist/scalerbuddy-for-firefox.xpi` â€” **primary download for regular Firefox & Zen (permanent install)**
   - `dist/scalerbuddy-for-firefox.zip` â€” **unsigned package** (for `about:debugging` temporary loading, Firefox ESR, or source inspection)
6. Add short release notes (what works, known limits, and a reminder that this is unofficial and for personal offline use where permitted by Scaler).
7. Click **Publish release**.

### Option B â€” GitHub CLI (`gh`), if installed

`gh` is not preinstalled on Windows; install it first with `winget install GitHub.cli` (and run `gh auth login`) if you prefer CLI releases:

```powershell
gh release create v1.0.0 `
  "dist/scalerbuddy-for-firefox.xpi" `
  "dist/scalerbuddy-for-firefox.zip" `
  --title "ScalerBuddy for Firefox v1.0.0" `
  --notes "Initial public release of ScalerBuddy for Firefox. Unofficial project; not affiliated with Scaler or Scaler++. Use only for content you have legitimate access to, in compliance with Scaler's terms, and do not redistribute recordings."
```

## 4. Your permanent download links for people

Because the two uploaded filenames are always `scalerbuddy-for-firefox.xpi` and `scalerbuddy-for-firefox.zip`, GitHub's **`releases/latest/download/`** URLs stay valid forever without editing them after each release:

- **Direct `.xpi` download link** (share this one with regular Firefox / Zen users):

```text
https://github.com/<your-username>/scalerbuddy-for-firefox/releases/latest/download/scalerbuddy-for-firefox.xpi
```

- **Direct unsigned `.zip` link** (source / temporary `about:debugging` / ESR users):

```text
https://github.com/<your-username>/scalerbuddy-for-firefox/releases/latest/download/scalerbuddy-for-firefox.zip
```

- **Human-readable Releases page** (good to share alongside direct links because it shows version notes and disclaimers):

```text
https://github.com/<your-username>/scalerbuddy-for-firefox/releases
```

**Tip for your download instructions to friends:**
GitHub serves `.xpi` files as generic binary downloads, so opening the link downloads the file to disk. Tell people:
> Download `scalerbuddy-for-firefox.xpi`, then in Firefox/Zen open `about:addons` â†’ gear icon âš™ â†’ **Install Add-on From Fileâ€¦** â†’ select the downloaded `.xpi`. Do **not** double-click it in Explorer expecting it to auto-open.

(The `README.md` in this repo already contains clickable relative download/install links that work automatically on GitHub under any username or repo name.)

## 5. Releasing an update later

1. Make and test your code changes.
2. Update `version` in both `manifest.json` and `package.json` (e.g., `1.0.0` â†’ `1.0.1`).
3. Commit on `main` and push:
   ```powershell
   git add -A
   git commit -m "Release v1.0.1"
   git push
   ```
4. Build and sign:
   ```powershell
   npm.cmd run release
   $env:WEB_EXT_API_KEY = "..."      # if not already set in this terminal
   $env:WEB_EXT_API_SECRET = "..."   # if not already set in this terminal
   npm.cmd run sign
   ```
5. Create tag + GitHub Release `v1.0.1` and upload the new `dist/scalerbuddy-for-firefox.xpi` and `dist/scalerbuddy-for-firefox.zip`. Users who installed the previous signed `.xpi` from you will not auto-update from GitHub (GitHub Releases are outside AMO's update service) â€” they simply download and install the new signed `.xpi` over the old one, keeping the same extension ID and settings. (Installing from `.xpi` over an existing install with the same `gecko.id` updates it cleanly.)

## 6. Handling ToS / complaint risk calmly

- Keep the "Unofficial / not affiliated" notices and personal-use / non-redistribution warnings in `README.md` and repo description intact. They don't create permission from Scaler, but they prevent your repo from misrepresenting affiliation or encouraging piracy.
- Never upload lecture recordings, screenshots showing other students' personal info, signed stream URLs, or session cookies to the repository or issues.
- If Scaler (or GitHub via a trademark/DMCA complaint, or an individual rights holder) contacts you asking for removal: the low-risk response is to comply â€” make the repository private or delete releases. On GitHub you control the repository directly and can make it private in **Settings â†’ Danger Zone â†’ Change repository visibility** within seconds without losing your local code. Even for an AMO unlisted signing, if you ever deleted something on AMO, already-downloaded signed `.xpi` files on users' machines normally continue working unless Mozilla actively blocklists an add-on.
