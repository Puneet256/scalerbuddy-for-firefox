# Terms of Use — ScalerBuddy for Firefox

**Last updated:** December 28, 2026
**Extension name:** ScalerBuddy for Firefox
**License of this project's source code:** MIT (`LICENSE`)

By downloading, installing, or using ScalerBuddy for Firefox (the "Extension"), you agree to these Terms of Use. If you do not agree, do not install or use the Extension, and uninstall it if already installed.

> ScalerBuddy for Firefox is a student-built, independent utility. It is **not affiliated with, endorsed by, or sponsored by Scaler / Scaler Education Pvt. Ltd. / InterviewBit**, by **Scaler++** or its author, or by Mozilla or Google. The Scaler and Scaler++ names belong to their respective owners and are used only to identify what the Extension works with.

## 1. What the Extension Does

ScalerBuddy for Firefox is a browser extension that runs locally in your own browser session, using your own login session on `scaler.com`. Its only purpose is to download recorded lectures and meetings that your own Scaler account can already access, saving them locally as standard MP4 file(s) with audio (merging multi-part recordings when possible and saving verified parts individually when they cannot be merged losslessly).

The Extension:

- **Does not unlock paid content, bypass payment, bypass login, alter grades, or grant access to anything your Scaler account cannot already reach.**
- **Does not bypass DRM.** DRM-protected streams (`SAMPLE-AES`, Widevine, FairPlay) are rejected. Standard AES-128 HLS segments whose keys are served to your logged-in session are decrypted locally on your device.
- Stops and fails cleanly on HTTP 401/403 rather than attempting to defeat expired signed URLs or access controls.
- **Does not collect, transmit, or share your personal data with the Extension's maintainer.** There is no maintainer-operated server, analytics, or tracking. See the Privacy section in `README.md`.

## 2. Eligibility and Your Relationship with Scaler

- You may use the Extension only if you have a legitimate Scaler account and are authorized to access the content you use it with.
- Your access to and use of Scaler remains governed by Scaler's own Terms of Use (`https://scaler.com/terms`) and any academic or community policies that apply to you.
- **Nothing in these Terms overrides Scaler's Terms or grants you any right to download, copy, or keep recordings.** Scaler's Terms restrict copying and downloading content unless Scaler specifically allows it and restrict distributing content without authorization. You are responsible for reviewing Scaler's current terms — including whether a particular recording may be downloaded — before using the Extension on it.

## 3. Your Responsibilities and Acceptable Use

You agree that you will:

- Use the Extension **only for your own personal, non-commercial offline viewing** of material you are authorized to access.
- **Not redistribute, share, upload, or publish** lecture recordings or other course material obtained with the Extension where doing so violates Scaler's terms or applicable copyright law. Course content and recordings remain copyrighted by their owners.
- **Not modify or use the Extension to circumvent access controls, paywalls, DRM, payment requirements, or academic integrity measures.**
- **Not share your Scaler account credentials** with others in order to use the Extension on their behalf.
- **Not use the Extension to generate abusive or excessive automated request volumes** against Scaler, its CDNs (such as CloudFront/S3), or any other service. Keep downloads to a reasonable personal pace.

You are solely responsible for how you use any material the Extension helps you download, and for any consequences with Scaler (including account suspension or termination under Scaler's own Terms) that result from your use of the Extension or of downloaded material.

## 4. Third-Party Services

The Extension interacts with services operated by third parties, including Scaler and recording delivery hosts (such as CloudFront and Amazon S3). Your use of those services remains governed by their own terms of service and privacy policies. The maintainer does not control those services and is not responsible for their availability, signed-URL expiry, upstream changes, or actions they take against accounts. Many Extension features may stop working if Scaler changes its website, player, APIs, or URL format.

## 5. Intellectual Property

- The Scaler name and marks, all course content, lecture recordings, problem statements, and Scaler website assets remain the property of their respective owners. Nothing in these Terms transfers any right in that material to you.
- The Extension's **own original source code** is licensed under the **MIT License** as stated in `LICENSE`. Third-party code included with the Extension (`lib/mux-mp4.min.js`) remains under its own license (Apache-2.0, see `lib/mux.js.LICENSE.txt` and `LICENSE`). Nothing in these Terms restricts rights granted to you under those software licenses.
- The Extension contains no code from Scaler++, which does not provide an open-source license for its code.

## 6. Availability, Changes, and Discontinuation

The Extension is a personal project maintained on a best-effort basis. It may break, change, or be discontinued at any time without notice — most often because Scaler changes something upstream. The maintainer may update, restrict, make private, or remove the source repository and/or any GitHub Release (including in response to a request from rights holders) at any time.

## 7. Disclaimer of Warranties

THE EXTENSION IS PROVIDED **"AS IS"** AND **"AS AVAILABLE"**, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING WITHOUT LIMITATION ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, OR NON-INFRINGEMENT.

The maintainer does not warrant that the Extension will be uninterrupted, error-free, compatible with every browser version or recording, or that downloaded or merged files will always be complete, playable, or available for every class. Verification checks reduce the chance of saving a broken file, but they are not a guarantee of completeness in every scenario.

## 8. Limitation of Liability

TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW:

- The maintainer shall not be liable for any indirect, incidental, special, consequential, exemplary, or punitive damages, or for any loss of data, missed classes, missed deadlines, academic or disciplinary consequences, loss of course access, account suspension or termination by Scaler, or third-party charges arising out of or related to the Extension.
- For any claim arising out of or relating to the Extension, the maintainer's total aggregate liability shall not exceed the amount you paid to obtain or use the Extension (which is **zero**).

Some jurisdictions do not allow certain limitations of liability, so parts of this section may not apply to you to the extent prohibited by local law.

## 9. Termination

You may stop using the Extension at any time by uninstalling it and deleting any local source or downloaded files you no longer want. The maintainer may discontinue distribution or development of the Extension at any time without notice. Discontinuation or removal of public repositories or releases does not automatically uninstall copies already installed on users' machines.

## 10. Changes to These Terms

Updates to these Terms will be published in `TERMS.md` in this repository with an updated "Last updated" date. Continuing to use the Extension after an update constitutes acceptance of the revised Terms (subject to any mandatory local consumer law rights you may have).

## 11. Contact

For questions, bug reports, or takedown/removal requests, open an issue on the **GitHub Issues** page of this repository (or use the contact listed on the GitHub Releases page if Issues are disabled).
