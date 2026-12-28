"use strict";

let activeTab = null;
let entry = null;
let downloadState = null;

const $ = (id) => document.getElementById(id);
const ACTIVE_STATUSES = new Set(["preparing", "downloading", "repacking", "verifying", "building", "saving"]);

function isScalerUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "scaler.com" || host.endsWith(".scaler.com");
  } catch (e) {
    return false;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return "";
  }
}

function formatBytes(n) {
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

function renderStatus() {
  const box = $("status-box");
  const msg = $("status-message");
  const pct = $("status-pct");
  const bar = $("progress-bar");
  const detail = $("status-detail");
  const error = $("status-error");
  const downloadBtn = $("download-btn");
  const cancelBtn = $("cancel-btn");
  const st = downloadState;
  const status = st && st.status;

  box.classList.remove("active", "done", "error", "cancelled");
  error.classList.add("hidden");
  error.textContent = "";

  if (!st || !status || status === "idle") {
    box.classList.add("hidden");
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Download highest quality";
    cancelBtn.classList.add("hidden");
    cancelBtn.disabled = false;
    return;
  }

  box.classList.remove("hidden");

  if (ACTIVE_STATUSES.has(status)) {
    box.classList.add("active");
    const isDownloading = status === "downloading";
    const percent = isDownloading ? Math.max(0, Math.min(100, st.percent || 0)) : (status === "preparing" ? 0 : 100);
    msg.textContent = st.message || "Working…";
    pct.textContent = isDownloading || percent > 0 ? Math.floor(percent) + "%" : "";
    bar.style.width = percent.toFixed(1) + "%";
    detail.textContent = st.detail || "";
    detail.classList.remove("hidden");
    downloadBtn.disabled = true;
    downloadBtn.textContent = isDownloading ? "Downloading…" : "Working…";
    // Once the browser is writing the finished file, cancel can no longer stop it.
    cancelBtn.classList.toggle("hidden", status === "saving");
    cancelBtn.disabled = false;
    return;
  }

  if (status === "done") {
    box.classList.add("done");
    msg.textContent = "Download complete";
    pct.textContent = "100%";
    bar.style.width = "100%";
    const name = baseFilename(st.filename);
    detail.textContent = st.detail || (name ? `Saved to ${name}${st.size ? " · " + formatBytes(st.size) : ""}` : "Saved to Downloads/Scaler/");
    detail.classList.remove("hidden");
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Download again";
    cancelBtn.classList.add("hidden");
    return;
  }

  if (status === "error") {
    box.classList.add("error");
    msg.textContent = "Download failed";
    pct.textContent = "";
    bar.style.width = "0%";
    detail.classList.add("hidden");
    error.textContent = st.error || st.detail || "Unknown error";
    error.classList.remove("hidden");
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Retry download";
    cancelBtn.classList.add("hidden");
    return;
  }

  if (status === "cancelled") {
    box.classList.add("cancelled");
    msg.textContent = "Download cancelled";
    pct.textContent = "";
    bar.style.width = "0%";
    detail.textContent = st.detail || "Click Download highest quality to try again.";
    detail.classList.remove("hidden");
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Download highest quality";
    cancelBtn.classList.add("hidden");
  }
}

function render() {
  const warning = $("warning");
  const empty = $("empty");
  const wrap = $("list-wrap");
  const candidates = entry && Array.isArray(entry.candidates) ? entry.candidates : [];
  const parts = entry && Array.isArray(entry.parts) ? entry.parts : [];

  if (!activeTab || !isScalerUrl(activeTab.url)) {
    warning.classList.remove("hidden");
    empty.classList.add("hidden");
    wrap.classList.add("hidden");
    return;
  }

  warning.classList.add("hidden");

  if (!candidates.length && !parts.length) {
    empty.classList.remove("hidden");
    wrap.classList.add("hidden");
    return;
  }

  empty.classList.add("hidden");
  wrap.classList.remove("hidden");

  const hasMaster = candidates.some((c) => c && c.kind === "master");
  if (parts.length > 1) {
    $("source-kind").textContent = `${parts.length} recording parts`;
    $("source-desc").textContent =
      `All ${parts.length} parts are downloaded and merged losslessly into one MP4 at the highest resolution common to every part.`;
  } else if (parts.length === 1 && !candidates.length) {
    $("source-kind").textContent = "Recording";
    $("source-desc").textContent =
      "The highest-quality video + audio variant is selected automatically when you start.";
  } else {
    $("source-kind").textContent = hasMaster ? "Master playlist" : "Captured playlist";
    $("source-desc").textContent = hasMaster
      ? "The highest-bandwidth video + audio variant is selected automatically when you start."
      : "The highest available captured stream is used.";
  }

  renderStatus();
}

async function load() {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs && tabs[0] ? tabs[0] : null;
  } catch (e) {
    activeTab = null;
  }

  if (activeTab) {
    const host = hostOf(activeTab.url);
    $("page-info").textContent = (activeTab.title || "Untitled") + (host ? " — " + host : "");
    $("page-info").title = activeTab.url || "";
  } else {
    $("page-info").textContent = "No active tab";
  }

  entry = null;
  downloadState = null;

  if (!activeTab || !isScalerUrl(activeTab.url)) {
    render();
    return;
  }

  try {
    const [streamsRes, stateRes] = await Promise.all([
      browser.runtime.sendMessage({ type: "GET_STREAMS", tabId: activeTab.id }).catch(() => null),
      browser.runtime.sendMessage({ type: "GET_DOWNLOAD_STATE", tabId: activeTab.id }).catch(() => null),
    ]);
    entry = streamsRes && streamsRes.ok ? streamsRes.entry : null;
    downloadState = stateRes && stateRes.ok ? stateRes.state : null;
  } catch (e) {
    console.warn("[Scaler MP4] Could not load captured streams:", e);
    entry = null;
    downloadState = null;
  }

  render();
}

async function startDownload() {
  if (!activeTab || !entry) return;
  const btn = $("download-btn");
  btn.disabled = true;
  try {
    const res = await browser.runtime.sendMessage({
      type: "START_DOWNLOAD",
      tabId: activeTab.id,
      title: activeTab.title || entry.title || "",
      pageUrl: entry.pageUrl || activeTab.url || "",
    });
    if (!res || !res.ok) throw new Error((res && res.error) || "Could not start the download.");
    if (res.state) downloadState = res.state;
    render();
  } catch (err) {
    downloadState = {
      status: "error",
      message: "Download failed",
      error: (err && err.message) || String(err),
      detail: "Could not start the download.",
    };
    renderStatus();
  }
}

async function cancelDownload() {
  if (!activeTab) return;
  const btn = $("cancel-btn");
  btn.disabled = true;
  try {
    await browser.runtime.sendMessage({ type: "CANCEL_DOWNLOAD", tabId: activeTab.id });
  } catch (e) { /* state update or timeout will restore UI */ }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "DOWNLOAD_STATE_UPDATE") return;
  if (!activeTab || msg.tabId !== activeTab.id) return;
  downloadState = msg.state || null;
  render();
});

$("refresh-btn").addEventListener("click", () => {
  load();
});
$("download-btn").addEventListener("click", startDownload);
$("cancel-btn").addEventListener("click", cancelDownload);

load();
