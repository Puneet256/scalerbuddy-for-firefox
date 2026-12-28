"use strict";

/*
 * ScalerBuddy for Firefox - background event page.
 *
 * Watches network requests from Scaler tabs for HLS playlists (.m3u8) and
 * records them per tab. Capture happens at the webRequest layer so it works
 * on every Scaler page/player (including /meetings/i/.../archive and players
 * running inside iframes) without depending on Scaler's DOM.
 */

const store = browser.storage.session || browser.storage.local;
const STORAGE_KEY = "scalerStreams";
const STATE_KEY = "scalerDownloadStates";
const MAX_CANDIDATES = 12;
const MAX_PARTS = 12;

let writeQueue = Promise.resolve();
let stateWriteQueue = Promise.resolve();

// One active download per tab, plus the latest published state per tab.
const runs = new Map();
const states = new Map();
let keepAliveTimer = null;

// MV3 background scripts run as event pages that unload when idle. While a
// download is active, make a lightweight extension API call every 20 s so a
// slow segment fetch or relay does not let the page be suspended mid-download.
function syncKeepAlive() {
  if (runs.size > 0) {
    if (!keepAliveTimer) {
      keepAliveTimer = setInterval(() => {
        if (!runs.size) return;
        try {
          Promise.resolve(browser.runtime.getPlatformInfo()).catch(() => {});
        } catch (e) { /* ignore */ }
      }, 20000);
    }
  } else if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function enqueue(fn) {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run;
}

async function readStreams() {
  try {
    const data = await store.get(STORAGE_KEY);
    return (data && data[STORAGE_KEY]) || {};
  } catch (err) {
    console.warn("[Scaler MP4] Could not read stored streams:", err);
    return {};
  }
}

async function writeStreams(streams) {
  try {
    await store.set({ [STORAGE_KEY]: streams });
  } catch (err) {
    console.warn("[Scaler MP4] Could not persist streams:", err);
  }
}

// ---------------------------------------------------------------------------
// Background download state
// ---------------------------------------------------------------------------
const ACTIVE_STATUSES = new Set(["preparing", "downloading", "repacking", "verifying", "building", "saving"]);
const DONE_STATUSES = new Set(["done", "error"]);

function isActiveStatus(status) {
  return ACTIVE_STATUSES.has(status);
}

function persistStates() {
  const snapshot = {};
  for (const [id, state] of states) snapshot[id] = state;
  stateWriteQueue = stateWriteQueue
    .then(() => store.set({ [STATE_KEY]: snapshot }))
    .catch(() => {});
  return stateWriteQueue;
}

// Load the last published states (for popup/pill after the event page wakes).
const statesReady = (async () => {
  try {
    const data = await store.get(STATE_KEY);
    const saved = (data && data[STATE_KEY]) || {};
    let changed = false;
    for (const [id, savedState] of Object.entries(saved)) {
      const tabId = Number(id);
      if (!Number.isFinite(tabId) || !savedState) continue;
      let state = savedState;
      if (isActiveStatus(state.status)) {
        // A previous background page was suspended mid-download.
        state = {
          ...state,
          status: "error",
          message: "Download failed",
          detail: "The background page was suspended before the download finished.",
          error: "The download was interrupted because the browser suspended the extension's background page. Please try again.",
          updatedAt: Date.now(),
        };
        changed = true;
      }
      states.set(tabId, state);
    }
    if (changed) persistStates();
  } catch (e) { /* ignore */ }
})();

function updateBadgeForState(tabId, state) {
  let text = "";
  let color = "#0f766e";
  if (!state || state.status === "idle") return;
  if (state.status === "downloading") {
    const pct = Math.max(0, Math.min(100, Math.floor(state.percent || 0)));
    text = pct + "%";
  } else if (state.status === "preparing" || state.status === "repacking" ||
             state.status === "verifying" || state.status === "building" ||
             state.status === "saving") {
    text = "…";
  } else if (state.status === "done") {
    text = "OK";
    color = "#047857";
  } else if (state.status === "error") {
    text = "!";
    color = "#b91c1c";
  } else if (state.status === "cancelled") {
    text = "MP4";
  }
  try {
    const t = browser.action.setBadgeText({ tabId, text });
    if (t && t.catch) t.catch(() => {});
    const c = browser.action.setBadgeBackgroundColor({ tabId, color });
    if (c && c.catch) c.catch(() => {});
  } catch (e) { /* ignore */ }
}

function setState(tabId, patch, options) {
  options = options || {};
  const prev = states.get(tabId) || { tabId, status: "idle" };
  const next = { ...prev, ...patch, tabId, updatedAt: Date.now() };
  states.set(tabId, next);
  if (options.silent) return next;

  updateBadgeForState(tabId, next);
  if (options.persist !== false) persistStates();
  browser.tabs.sendMessage(tabId, { type: "DOWNLOAD_STATE", state: next }).catch(() => {});
  browser.runtime.sendMessage({ type: "DOWNLOAD_STATE_UPDATE", tabId, state: next }).catch(() => {});
  return next;
}

function pickBestCandidate(entry) {
  const candidates = (entry && Array.isArray(entry.candidates)) ? entry.candidates : [];
  if (!candidates.length) return null;
  // The master playlist lets the engine pick the highest-quality muxed variant.
  // background.js keeps masters first (and newest first within each kind).
  const master = candidates.find((c) => c && c.kind === "master");
  return master || candidates[0];
}

async function executeDownload(run, opts) {
  const tabId = run.tabId;
  let lastProgressAt = 0;
  let lastPhase = "";
  try {
    if (typeof ScalerEngine === "undefined") {
      throw new Error("Download engine failed to load (lib/download-engine.js)");
    }
    const result = await ScalerEngine.download({
      playlistUrl: opts.playlistUrl,
      parts: opts.parts || null,
      alternatePlaylistUrls: opts.alternatePlaylistUrls || [],
      tabId,
      title: opts.title,
      pageUrl: opts.pageUrl,
      signal: run.controller.signal,
      onLog: (message) => {
        console.log("[Scaler MP4] " + message);
      },
      onProgress: (p) => {
        if (run.controller.signal.aborted) return;
        const now = Date.now();
        const downloading = p.status === "downloading";
        const changedPhase = p.status !== lastPhase;
        lastPhase = p.status;
        const atEnd = downloading && p.total && p.processed >= p.total;
        const shouldPublish = !downloading || changedPhase || atEnd || (now - lastProgressAt >= 150);
        if (!shouldPublish) {
          // Keep the in-memory state fresh without spamming UI/storage.
          setState(tabId, { ...p, error: null }, { silent: true });
          return;
        }
        lastProgressAt = now;
        setState(tabId, { ...p, error: null });
      },
    });

    const summary = result.verification.summary;
    const savedParts = Array.isArray(result.savedParts) ? result.savedParts : null;
    const savedPath = (result.saved && result.saved.filename) ? result.saved.filename : result.filename;
    const partSummary = savedParts
      ? `Saved ${savedParts.length} parts individually (could not merge losslessly) · `
      : (result.partCount > 1 ? `${result.partCount} parts merged · ` : "");
    const current = states.get(tabId) || {};
    setState(tabId, {
      status: "done",
      percent: 100,
      processed: current.total || 0,
      total: current.total || 0,
      message: savedParts ? `Downloaded ${savedParts.length} parts` : "Download complete",
      detail: `${savedParts ? "" : "Saved to " + savedPath + " · "}${ScalerEngine.formatBytes(result.size)} · ` +
        `${partSummary}Verified: ${summary}`,
      filename: savedParts ? (savedParts[0] ? savedParts[0].filename : savedPath) : savedPath,
      files: savedParts ? savedParts.map((p) => p.filename).filter(Boolean) : (savedPath ? [savedPath] : []),
      size: result.size,
      verification: summary,
      duration: result.duration,
      partCount: result.partCount || 1,
      error: null,
    });
  } catch (err) {
    if (run.controller.signal.aborted) {
      setState(tabId, {
        status: "cancelled",
        percent: 0,
        message: "Download cancelled",
        detail: "Click Download MP4 to try again.",
        error: null,
      });
    } else {
      const rawMessage = err && err.message ? err.message : String(err);
      const message = (typeof ScalerEngine !== "undefined" && ScalerEngine.withExpiryHint)
        ? ScalerEngine.withExpiryHint(rawMessage)
        : rawMessage;
      console.warn("[Scaler MP4] Download failed:", message);
      const firstLine = String(message).split("\n")[0];
      setState(tabId, {
        status: "error",
        message: "Download failed",
        detail: firstLine.length > 160 ? firstLine.slice(0, 157) + "…" : firstLine,
        error: message,
      });
    }
  } finally {
    runs.delete(tabId);
    syncKeepAlive();
  }
}

async function startDownload(tabId, msg) {
  await statesReady;
  tabId = Number(tabId);
  if (!Number.isFinite(tabId)) return { ok: false, error: "No source tab." };
  if (runs.has(tabId)) {
    return { ok: true, alreadyRunning: true, state: states.get(tabId) || null };
  }

  const streams = await readStreams();
  const entry = streams[String(tabId)];
  const candidate = pickBestCandidate(entry);
  const entryParts = (entry && Array.isArray(entry.parts) ? entry.parts : [])
    .filter((p) => p && typeof p.url === "string" && p.url);
  const partUrls = entryParts.map((p) => p.url);
  if (!partUrls.length && (!candidate || !candidate.url)) {
    return {
      ok: false,
      error: "No stream captured yet. Press play on the video, wait a couple of seconds, then try again.",
    };
  }
  const playlistUrl = partUrls[0] || candidate.url;
  // If URL-name heuristics put a media playlist first, the engine checks these
  // alternates for a real master playlist before settling for one variant.
  // With multiple parts the captured candidates belong to whichever part was
  // playing, so they must not be mixed into the other parts' resolution.
  const alternatePlaylistUrls = partUrls.length > 1
    ? []
    : (Array.isArray(entry.candidates) ? entry.candidates : [])
      .filter((c) => c && c.url && c.url !== playlistUrl)
      .map((c) => c.url);
  if (runs.has(tabId)) {
    return { ok: true, alreadyRunning: true, state: states.get(tabId) || null };
  }

  let tab = null;
  try {
    tab = await browser.tabs.get(tabId);
  } catch (e) { /* tab may be gone */ }

  const title = (msg && msg.title) || entry.title || (tab && tab.title) || "";
  const pageUrl = (msg && msg.pageUrl) || entry.pageUrl || (tab && tab.url) || "";
  const controller = new AbortController();
  const run = { tabId, controller, startedAt: Date.now() };
  runs.set(tabId, run);
  syncKeepAlive();

  setState(tabId, {
    status: "preparing",
    percent: 0,
    processed: 0,
    total: 0,
    downloadedBytes: 0,
    message: "Reading playlist…",
    detail: "Selecting highest quality automatically",
    error: null,
    filename: null,
    size: null,
    verification: null,
    duration: null,
    startedAt: run.startedAt,
  });

  executeDownload(run, {
    playlistUrl,
    parts: partUrls.length > 1 ? partUrls : null,
    alternatePlaylistUrls,
    title,
    pageUrl,
  }).catch(() => {});

  return { ok: true, started: true, state: states.get(tabId) || null };
}

function cancelDownload(tabId) {
  tabId = Number(tabId);
  const run = runs.get(tabId);
  if (!run) return { ok: false, error: "No active download for this tab." };
  try { run.controller.abort(); } catch (e) { /* ignore */ }
  return { ok: true };
}

function stripHash(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch (e) {
    return String(url || "");
  }
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch (e) {
    return "";
  }
}

function isM3u8(url) {
  return pathnameOf(url).includes(".m3u8");
}

function classify(url) {
  const p = pathnameOf(url);
  if (/(master|manifest|index)[^/]*\.m3u8$/.test(p) || /(master|manifest)/.test(p)) {
    return "master";
  }
  return "variant";
}

function normalizeKey(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch (e) {
    return String(url || "");
  }
}

function scheduleNotify(tabId) {
  // Tell the content script in the tab to show its floating button. If the
  // document is still loading / has no content script yet, this fails quietly;
  // the content script also asks for streams once it loads.
  browser.tabs.sendMessage(tabId, { type: "SCALER_STREAM_CAPTURED" }).catch(() => {});
}

function setBadge(tabId) {
  const state = states.get(tabId);
  if (state && (isActiveStatus(state.status) || DONE_STATUSES.has(state.status))) {
    return; // keep progress / completion / error badge
  }
  try {
    const p = browser.action.setBadgeText({ tabId, text: "MP4" });
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* ignore */ }
}

function clearBadge(tabId) {
  if (runs.has(tabId)) return; // active download keeps its badge
  states.delete(tabId);
  persistStates();
  try {
    const p = browser.action.setBadgeText({ tabId, text: "" });
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* ignore */ }
}

function addCandidate(tabId, rawUrl, meta) {
  if (typeof tabId !== "number" || tabId < 0) return;
  if (!rawUrl || !isM3u8(rawUrl)) return;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (e) {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;

  const key = normalizeKey(rawUrl);
  const kind = classify(rawUrl);
  const now = Date.now();
  meta = meta || {};
  // Requests can come from iframes or about:blank documents; only keep real
  // http(s) page URLs as the tab's page URL.
  const pageUrl = /^https?:\/\//i.test(String(meta.pageUrl || "")) ? String(meta.pageUrl) : "";

  enqueue(async () => {
    const streams = await readStreams();
    const id = String(tabId);
    let entry = streams[id];

    if (!entry) {
      entry = {
        tabId,
        pageUrl: pageUrl,
        title: meta.title || "",
        candidates: [],
        parts: [],
        createdAt: now,
        updatedAt: now,
      };
    }

    // Stale entries for other pages are cleared by tabs.onUpdated (reload or
    // URL change), not here, because requests for one page may legitimately
    // originate from different frames/documents.
    entry.pageUrl = pageUrl || entry.pageUrl || "";
    entry.title = meta.title || entry.title || "";
    entry.updatedAt = now;

    const existing = entry.candidates.find((c) => c.key === key);
    if (existing) {
      existing.url = rawUrl;
      existing.lastSeen = now;
      existing.kind = kind;
    } else {
      entry.candidates.push({
        key,
        url: rawUrl,
        kind,
        path: parsed.pathname,
        host: parsed.host,
        firstSeen: now,
        lastSeen: now,
      });
    }

    // Master playlists first, then most recently seen.
    entry.candidates.sort((a, b) => {
      const am = a.kind === "master" ? 1 : 0;
      const bm = b.kind === "master" ? 1 : 0;
      if (am !== bm) return bm - am;
      return b.lastSeen - a.lastSeen;
    });
    if (entry.candidates.length > MAX_CANDIDATES) {
      entry.candidates.length = MAX_CANDIDATES;
    }

    streams[id] = entry;
    await writeStreams(streams);

    setBadge(tabId);
    scheduleNotify(tabId);
  });
}

function normalizeParts(rawParts) {
  if (!Array.isArray(rawParts)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawParts) {
    const raw = typeof item === "string" ? item : (item && (item.url || item.src));
    if (!raw || typeof raw !== "string") continue;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (e) {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    out.push({
      key: normalizeKey(raw),
      url: raw,
      host: parsed.host,
      path: parsed.pathname,
    });
    if (out.length >= MAX_PARTS) break;
  }
  return out;
}

// Scaler's class-session page exposes every recording part in its API response
// (`recordingLinks`). The page hook forwards that list so all parts are known
// before playback starts (the player itself only requests the selected part).
function addParts(tabId, rawParts, meta) {
  if (typeof tabId !== "number" || tabId < 0) return Promise.resolve();
  const parts = normalizeParts(rawParts);
  if (!parts.length) return Promise.resolve();
  meta = meta || {};
  const now = Date.now();
  const pageUrl = /^https?:\/\//i.test(String(meta.pageUrl || "")) ? String(meta.pageUrl) : "";
  const title = String(meta.title || "");
  return enqueue(async () => {
    const streams = await readStreams();
    const id = String(tabId);
    let entry = streams[id];
    if (!entry) {
      entry = {
        tabId,
        pageUrl,
        title,
        candidates: [],
        parts: [],
        createdAt: now,
        updatedAt: now,
      };
    }
    entry.parts = parts;
    entry.pageUrl = pageUrl || entry.pageUrl || "";
    entry.title = title || entry.title || "";
    entry.updatedAt = now;
    streams[id] = entry;
    await writeStreams(streams);

    setBadge(tabId);
    scheduleNotify(tabId);
  });
}

function removeTabEntry(tabId) {
  enqueue(async () => {
    const streams = await readStreams();
    const id = String(tabId);
    if (streams[id]) {
      delete streams[id];
      await writeStreams(streams);
    }
    clearBadge(tabId);
  });
}

// ---------------------------------------------------------------------------
// Network capture
// ---------------------------------------------------------------------------
browser.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!details || details.tabId < 0) return;
    if (!isM3u8(details.url)) return;

    // Requests made by our own extension pages (e.g. the downloader fetching
    // the playlist in a moz-extension tab) must not pollute the capture list.
    const docUrl = details.documentUrl || details.originUrl || "";
    if (docUrl.startsWith("moz-extension://")) return;

    addCandidate(details.tabId, details.url, {
      pageUrl: docUrl,
    });
  },
  {
    urls: [
      "*://scaler.com/*",
      "*://*.scaler.com/*",
      "*://*.cloudfront.net/*",
      "*://*.amazonaws.com/*",
    ],
  }
);

// Clear captures when a tab is navigating to a new page or closing.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    removeTabEntry(tabId);
  } else if (changeInfo.url) {
    enqueue(async () => {
      const streams = await readStreams();
      const entry = streams[String(tabId)];
      if (!entry || !entry.pageUrl) return;
      let oldPath = "";
      let newPath = "";
      try {
        oldPath = new URL(entry.pageUrl).pathname;
        newPath = new URL(changeInfo.url).pathname;
      } catch (e) {
        return;
      }
      if (oldPath && newPath && oldPath !== newPath) {
        delete streams[String(tabId)];
        await writeStreams(streams);
        clearBadge(tabId);
      }
    });
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  cancelDownload(tabId);
  states.delete(tabId);
  persistStates();
  removeTabEntry(tabId);
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  // Fallback capture from the content script's PerformanceObserver.
  if (msg.type === "M3U8_CAPTURED") {
    const tab = sender.tab;
    if (tab && tab.id != null && msg.url) {
      addCandidate(tab.id, msg.url, {
        pageUrl: msg.pageUrl || tab.url || "",
        title: msg.title || tab.title || "",
      });
    }
    return;
  }

  // Ordered recording parts discovered by the MAIN-world page hook from
  // Scaler's class-session API responses (recordingLinks / recording_links).
  if (msg.type === "RECORDING_PARTS") {
    const tab = sender.tab;
    (async () => {
      if (!tab || tab.id == null) throw new Error("No source tab.");
      await addParts(tab.id, msg.parts, {
        pageUrl: msg.pageUrl || tab.url || "",
        title: msg.title || tab.title || "",
      });
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (msg.type === "GET_STREAMS" || msg.type === "GET_MY_STREAMS") {
    const tabId = msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id;
    (async () => {
      const streams = await readStreams();
      const entry = tabId != null ? streams[String(tabId)] || null : null;
      sendResponse({ ok: true, entry });
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  // Floating button in the page was clicked: start the highest-quality
  // download in the background. No new tab is opened.
  if (msg.type === "START_DOWNLOAD_FROM_TAB") {
    const tab = sender.tab;
    (async () => {
      if (!tab || tab.id == null) throw new Error("No source tab.");
      const res = await startDownload(tab.id, { title: msg.title || tab.title || "" });
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  // Popup "Download highest quality" button: runs in the background for the
  // active tab; the popup only displays progress/status.
  if (msg.type === "START_DOWNLOAD") {
    (async () => {
      const res = await startDownload(msg.tabId, { title: msg.title || "", pageUrl: msg.pageUrl || "" });
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (msg.type === "CANCEL_DOWNLOAD") {
    (async () => {
      await statesReady;
      const res = cancelDownload(msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id);
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (msg.type === "GET_DOWNLOAD_STATE") {
    (async () => {
      await statesReady;
      const rawId = msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id;
      const tabId = Number(rawId);
      const state = Number.isFinite(tabId) ? (states.get(tabId) || null) : null;
      sendResponse({ ok: true, state, active: Number.isFinite(tabId) && runs.has(tabId) });
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }
});

// Set badge colors once.
try {
  browser.action.setBadgeBackgroundColor({ color: "#0f766e" });
} catch (e) { /* ignore */ }
