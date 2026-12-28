"use strict";

/*
 * ScalerBuddy for Firefox - content script (runs on scaler.com pages).
 *
 * 1. Fallback stream capture via PerformanceObserver (the background also
 *    watches webRequest, which is the primary/dependable capture path).
 * 2. Floating "Download MP4" pill in a Shadow DOM, shown on any Scaler page
 *    once an HLS playlist has been observed for the tab. No Scaler-specific
 *    selectors are used.
 * 3. Same-origin fetch proxy fallback for the background download engine: if
 *    an extension fetch of a playlist/segment fails (CORS, cookies, Referer),
 *    the engine can relay that request through this Scaler tab.
 */
(function () {
  if (window.__scalerMp4ContentLoaded) return;
  window.__scalerMp4ContentLoaded = true;

  const isTopFrame = window.top === window;
  const B64_CHUNK = 3 * 8192;
  let capturedPartsCount = 0;
  let lastPartsSignature = "";

  // -------------------------------------------------------------------------
  // 1. Fallback capture
  // -------------------------------------------------------------------------
  const reported = new Set();

  function reportUrl(url) {
    try {
      const u = new URL(url, location.href);
      if (!u.pathname.toLowerCase().includes(".m3u8")) return;
      const key = u.origin + u.pathname;
      if (reported.has(key)) return;
      reported.add(key);
      browser.runtime
        .sendMessage({
          type: "M3U8_CAPTURED",
          url: u.href,
          pageUrl: location.href,
          title: document.title || "",
        })
        .catch(() => {});
    } catch (e) { /* ignore */ }
  }

  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry || !entry.name) continue;
        reportUrl(entry.name);
      }
    });
    observer.observe({ type: "resource", buffered: true });
  } catch (e) {
    console.warn("[Scaler MP4] PerformanceObserver unavailable:", e);
  }

  try {
    performance.getEntriesByType("resource").forEach((entry) => reportUrl(entry.name));
  } catch (e) { /* ignore */ }

  // -------------------------------------------------------------------------
  // 1b. Recording parts discovered by the MAIN-world page hook
  // -------------------------------------------------------------------------
  function forwardParts(rawParts) {
    if (!isTopFrame) return;
    const parts = (Array.isArray(rawParts) ? rawParts : [])
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter((p) => /^https?:\/\//i.test(p));
    if (!parts.length) return;
    const signature = String(location.href) + "\n" + parts.join("\n");
    if (signature === lastPartsSignature) return;
    lastPartsSignature = signature;
    capturedPartsCount = parts.length;
    browser.runtime
      .sendMessage({
        type: "RECORDING_PARTS",
        parts,
        pageUrl: location.href,
        title: document.title || "",
      })
      .then((res) => {
        if (!res || !res.ok) {
          lastPartsSignature = "";
          return;
        }
        showWidget();
        applyDownloadState(currentDownloadState);
      })
      .catch(() => {
        lastPartsSignature = "";
      });
  }

  if (isTopFrame) {
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.__scalerMp4 !== true || data.type !== "RECORDING_PARTS") return;
      forwardParts(data.parts);
    });
  }

  // Durable handoff from the page hook (covers parts found before this
  // document_idle script registered its message listener).
  function readPartsHandoff() {
    if (!isTopFrame) return;
    try {
      const raw = document.documentElement && document.documentElement.getAttribute("data-scaler-mp4-parts");
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.parts) || !data.parts.length) return;
      let samePath = true;
      try {
        samePath = new URL(data.href, location.href).pathname === location.pathname;
      } catch (e) { /* ignore */ }
      if (samePath) forwardParts(data.parts);
    } catch (e) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // 2. Floating button
  // -------------------------------------------------------------------------
  let widgetHost = null;
  let widgetShadow = null;
  let widgetSub = null;
  let widgetButton = null;
  let widgetTitle = null;
  let widgetDot = null;
  let currentDownloadState = null;

  function formatBytesShort(n) {
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return Math.round(n) + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function baseFilename(path) {
    const parts = String(path || "").split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  }

  function applyDownloadState(state) {
    currentDownloadState = state || null;
    if (!ensureWidget()) return;
    if (!widgetButton || !widgetTitle || !widgetSub) return;

    const status = state && state.status;
    widgetSub.classList.remove("error");
    if (widgetDot) widgetDot.classList.remove("error");

    if (!state || status === "idle") {
      widgetButton.disabled = false;
      widgetTitle.textContent = "Download MP4";
      widgetSub.textContent = capturedPartsCount > 1
        ? `${capturedPartsCount} parts merged into one MP4 · highest quality`
        : "Highest quality · Scaler stream detected";
      widgetButton.title = capturedPartsCount > 1
        ? `Download all ${capturedPartsCount} recording parts merged into one highest-quality MP4 (no new tab)`
        : "Download the highest quality MP4 (no new tab)";
      return;
    }

    if (status === "cancelled") {
      widgetButton.disabled = false;
      widgetTitle.textContent = "Download MP4";
      widgetSub.textContent = "Download cancelled — click to retry";
      widgetButton.title = "Download the highest quality MP4 (no new tab)";
      return;
    }

    if (status === "done") {
      widgetButton.disabled = false;
      widgetTitle.textContent = "Download again";
      const name = baseFilename(state.filename);
      widgetSub.textContent = `Saved${name ? ": " + name : ""}${state.size ? " · " + formatBytesShort(state.size) : ""}`;
      widgetButton.title = state.detail || "Saved";
      return;
    }

    if (status === "error") {
      widgetButton.disabled = false;
      widgetTitle.textContent = "Retry download";
      widgetSub.textContent = state.detail || "Download failed — click to retry";
      widgetSub.classList.add("error");
      if (widgetDot) widgetDot.classList.add("error");
      widgetButton.title = state.error || state.detail || "Download failed";
      return;
    }

    // Active phases: preparing, downloading, repacking, verifying, building, saving.
    widgetButton.disabled = true;
    if (status === "downloading") {
      const pct = Math.max(0, Math.min(100, Math.floor(state.percent || 0)));
      widgetTitle.textContent = `Downloading ${pct}%`;
      const partInfo = state.partCount > 1 && state.partIndex ? `Part ${state.partIndex}/${state.partCount}` : "";
      const segments = state.total ? `${(state.processed || 0).toLocaleString()} / ${state.total.toLocaleString()} segments` : (state.message || "");
      const bytes = state.downloadedBytes ? formatBytesShort(state.downloadedBytes) : "";
      widgetSub.textContent = [partInfo, segments, bytes].filter(Boolean).join(" · ") || "Downloading…";
    } else {
      widgetTitle.textContent = state.message || "Working…";
      widgetSub.textContent = state.detail || "";
    }
    widgetButton.title = state.message || "Downloading";
  }

  function ensureWidget() {
    if (!isTopFrame) return null;
    if (widgetHost && document.documentElement.contains(widgetHost)) return widgetHost;

    widgetHost = document.createElement("div");
    widgetHost.id = "scaler-mp4-widget-host";
    widgetHost.style.cssText =
      "all: initial; position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;";
    widgetShadow = widgetHost.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .pill {
        display: inline-flex; align-items: center; gap: 10px;
        padding: 10px 16px 10px 12px; border-radius: 999px;
        border: 1px solid rgba(148, 163, 184, 0.35);
        background: linear-gradient(135deg, #0f172a 0%, #134e4a 100%);
        color: #f8fafc; cursor: pointer; user-select: none;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
        transition: transform 150ms ease, box-shadow 150ms ease, border-color 150ms ease;
      }
      .pill:hover {
        transform: translateY(-1px);
        border-color: rgba(52, 211, 153, 0.7);
        box-shadow: 0 14px 34px rgba(0, 0, 0, 0.45);
      }
      .pill:active { transform: translateY(0); }
      .pill[disabled] { opacity: 0.75; cursor: progress; }
      .dot {
        width: 9px; height: 9px; border-radius: 50%;
        background: #34d399; box-shadow: 0 0 10px rgba(52, 211, 153, 0.9);
        flex: none;
      }
      .icon {
        display: inline-flex; align-items: center; justify-content: center;
        width: 26px; height: 26px; border-radius: 50%;
        background: rgba(52, 211, 153, 0.16); flex: none;
      }
      .text { display: flex; flex-direction: column; line-height: 1.2; text-align: left; min-width: 0; }
      .title { font-size: 13px; font-weight: 700; letter-spacing: 0.01em; }
      .sub {
        font-size: 11px; font-weight: 400; color: #94a3b8; margin-top: 2px;
        max-width: 250px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .sub.error { color: #fca5a5; }
      .dot.error { background: #f87171; box-shadow: 0 0 10px rgba(248, 113, 113, 0.9); }
    `;

    widgetButton = document.createElement("button");
    widgetButton.className = "pill";
    widgetButton.type = "button";
    widgetButton.title = "Download the highest quality MP4 (no new tab)";

    const icon = document.createElement("span");
    icon.className = "icon";
    icon.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

    const text = document.createElement("span");
    text.className = "text";
    widgetTitle = document.createElement("span");
    widgetTitle.className = "title";
    widgetTitle.textContent = "Download MP4";
    widgetSub = document.createElement("span");
    widgetSub.className = "sub";
    widgetSub.textContent = "Highest quality · Scaler stream detected";
    text.append(widgetTitle, widgetSub);

    widgetDot = document.createElement("span");
    widgetDot.className = "dot";

    widgetButton.append(icon, text, widgetDot);
    widgetButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (widgetButton.disabled) return;
      widgetButton.disabled = true;
      widgetSub.classList.remove("error");
      if (widgetDot) widgetDot.classList.remove("error");
      widgetSub.textContent = "Starting download…";
      browser.runtime
        .sendMessage({ type: "START_DOWNLOAD_FROM_TAB", title: document.title || "" })
        .then((res) => {
          if (!res || !res.ok) {
            throw new Error((res && res.error) || "Could not start the download.");
          }
          if (res.state) applyDownloadState(res.state);
          // Otherwise wait for the DOWNLOAD_STATE updates; keep disabled.
        })
        .catch((err) => {
          widgetButton.disabled = false;
          widgetSub.classList.add("error");
          if (widgetDot) widgetDot.classList.add("error");
          widgetSub.textContent = (err && err.message) || "Could not start the download";
          widgetButton.title = (err && err.message) || "Could not start the download";
        });
    });

    widgetShadow.append(style, widgetButton);
    document.documentElement.appendChild(widgetHost);
    if (currentDownloadState) applyDownloadState(currentDownloadState);
    return widgetHost;
  }

  function showWidget() {
    try {
      ensureWidget();
    } catch (e) {
      console.warn("[Scaler MP4] Could not show widget:", e);
    }
  }

  // -------------------------------------------------------------------------
  // 3. Messages from background / downloader page
  // -------------------------------------------------------------------------
  function toBase64(bytes) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += B64_CHUNK) {
      const slice = bytes.subarray(i, i + B64_CHUNK);
      parts.push(btoa(String.fromCharCode.apply(null, slice)));
    }
    return parts.join("");
  }

  async function proxyFetch(msg) {
    try {
      const init = { credentials: "include", cache: "no-store" };
      if (msg.headers && typeof msg.headers === "object") {
        init.headers = msg.headers;
      }
      const hasRange = !!(msg.headers && typeof msg.headers === "object" && msg.headers.Range);
      let res;
      try {
        res = await fetch(msg.url, init);
      } catch (e) {
        // Retry without custom headers (some headers can trigger failed
        // preflights), but never drop a Range header: that would return the
        // whole file instead of the requested byte range.
        if (hasRange) throw e;
        res = await fetch(msg.url, { credentials: "include", cache: "no-store" });
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: "HTTP " + res.status,
          contentType: res.headers ? (res.headers.get("content-type") || "") : "",
          finalUrl: res.url || msg.url || "",
        };
      }
      const contentType = res.headers ? (res.headers.get("content-type") || "") : "";
      const finalUrl = res.url || msg.url || "";
      if (msg.responseType === "text") {
        return { ok: true, status: res.status, data: await res.text(), contentType, finalUrl };
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      return { ok: true, status: res.status, data: toBase64(buf), encoding: "base64", contentType, finalUrl };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "SCALER_STREAM_CAPTURED") {
      showWidget();
      if (currentDownloadState) applyDownloadState(currentDownloadState);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "DOWNLOAD_STATE") {
      applyDownloadState(msg.state || null);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "FETCH_PROXY") {
      proxyFetch(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
      return true;
    }
  });

  // On load, ask the background whether this tab already has a captured stream
  // (e.g. if the playlist request happened before this script was ready) or a
  // background download in progress / recently finished.
  Promise.all([
    browser.runtime.sendMessage({ type: "GET_MY_STREAMS" }).catch(() => null),
    browser.runtime.sendMessage({ type: "GET_DOWNLOAD_STATE" }).catch(() => null),
  ]).then(([streamsRes, stateRes]) => {
    const entry = streamsRes && streamsRes.ok ? streamsRes.entry : null;
    const partsCount = entry && Array.isArray(entry.parts) ? entry.parts.length : 0;
    if (partsCount) capturedPartsCount = partsCount;
    const hasStreams = !!(entry && (
      (entry.candidates && entry.candidates.length) || partsCount
    ));
    const state = stateRes && stateRes.ok ? stateRes.state : null;
    if (hasStreams || (state && state.status && state.status !== "idle")) {
      showWidget();
      if (state) applyDownloadState(state);
    }
    readPartsHandoff();
  }).catch(() => {
    readPartsHandoff();
  });
})();
