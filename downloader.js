"use strict";

/*
 * ScalerBuddy for Firefox - downloader page logic.
 *
 * Flow:
 *   read captured playlist -> let user pick quality -> download HLS segments
 *   concurrently in order -> decrypt AES-128 if needed -> transmux MPEG-TS to
 *   fMP4 with mux.js (or pass through already-fMP4 segments) -> repack to a
 *   standard non-fragmented MP4 -> verify completeness -> build Blob -> save
 *   as .mp4 via browser.downloads.
 */

const CONCURRENCY = 6;
const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 45000;
const PROXY_TIMEOUT_MS = 60000;
const B64_CHUNK = 3 * 8192;

const $ = (id) => document.getElementById(id);

const query = new URLSearchParams(location.search);
const initialUrl = query.get("url") || "";
const sourceTabId = Number(query.get("tabId")) || null;
const pageUrl = query.get("pageUrl") || "";
const rawTitle = query.get("title") || "";
const displayTitle = deriveTitle(rawTitle, pageUrl);

let fetcher = null;
let setup = null;
let activeRun = null;
let keyCache = new Map();
let lastDownload = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function deriveTitle(title, url) {
  let t = String(title || "").trim();
  const stripped = t.replace(/\s*[|•\-–—]\s*Scaler\s*$/i, "").trim();
  if (stripped) t = stripped;
  if (!t) {
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      const i = parts.indexOf("i");
      if (i >= 0 && parts[i + 1]) t = parts[i + 1];
      else if (parts.length >= 2) t = parts[parts.length - 2];
      else if (parts.length) t = parts[0];
    } catch (e) { /* ignore */ }
  }
  if (!t) t = "Scaler recording";
  return t.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || "Scaler recording";
}

function sanitizeFileBase(name) {
  const cleaned = String(name || "Scaler recording")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 105);
  return cleaned || "Scaler recording";
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return "";
  }
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : u.pathname;
  } catch (e) {
    return String(url || "");
  }
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return Math.round(n) + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  seconds = Math.round(seconds);
  if (seconds < 60) return seconds + "s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

function formatExactDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const totalTenths = Math.round(seconds * 10);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const ss = String(s).padStart(2, "0") + "." + tenths + "s";
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${ss}`;
  if (m > 0) return `${m}m ${ss}`;
  return `${s}.${tenths}s`;
}

function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function verifyResult(result, playlistSegments, processedSegments) {
  const total = playlistSegments.length;
  if (processedSegments !== total || result.segmentCount !== total) {
    throw new Error(
      `Completeness check failed: only ${Math.min(processedSegments, result.segmentCount)} of ${total} segments were processed. The MP4 was not saved.`
    );
  }

  const stats = result.remux;
  if (!stats || !Array.isArray(stats.tracks)) {
    throw new Error("Completeness check failed: the repacked MP4 has no track information. The MP4 was not saved.");
  }

  const problems = [];
  const declaredVideo = stats.tracks.find((t) => t.handler === "vide");
  const declaredAudio = stats.tracks.find((t) => t.handler === "soun");
  const video = declaredVideo && declaredVideo.sampleCount > 0 ? declaredVideo : null;
  const audio = declaredAudio && declaredAudio.sampleCount > 0 ? declaredAudio : null;

  if (!declaredVideo) problems.push("the MP4 has no video track");
  else if (!video) problems.push("the video track contains no samples");
  else if (!(declaredVideo.chunkCount > 0 && declaredVideo.fragmentCount > 0)) {
    problems.push("the video track contains no media fragments");
  }
  if (!declaredAudio) problems.push("the MP4 has no audio track");
  else if (!audio) problems.push("the audio track contains no samples");
  else if (!(declaredAudio.chunkCount > 0 && declaredAudio.fragmentCount > 0)) {
    problems.push("the audio track contains no media fragments");
  }
  if (!(stats.chunkCount > 0) || !(stats.trafCount > 0)) {
    problems.push("no media fragments were found in the stream");
  }
  if (stats.emptyFragments > 0) {
    problems.push(`${stats.emptyFragments} media fragment${stats.emptyFragments === 1 ? "" : "s"} contained no samples`);
  }
  if (stats.tfdtBackwards > 0) {
    problems.push(`${stats.tfdtBackwards} media fragment${stats.tfdtBackwards === 1 ? "" : "s"} went backwards in time`);
  }

  const expected = result.totalDuration;
  const tolerance = Math.max(1, total * 0.002);

  if (!(expected > 0)) {
    problems.push("the playlist has no usable segment durations to verify against");
  } else {
    const checkTrack = (label, track) => {
      if (!track) return;
      if (!(track.duration > 0)) {
        problems.push(`the ${label} track has zero duration`);
        return;
      }
      const delta = track.duration - expected;
      if (Math.abs(delta) > tolerance) {
        problems.push(
          `${label} duration ${formatExactDuration(track.duration)} is ${formatExactDuration(Math.abs(delta))} ` +
          `${delta < 0 ? "shorter" : "longer"} than the playlist duration ${formatExactDuration(expected)} ` +
          `(allowed ±${formatExactDuration(tolerance)})`
        );
      }
    };
    checkTrack("video", video);
    checkTrack("audio", audio);
    if (video && audio && Math.abs(video.duration - audio.duration) > tolerance) {
      problems.push(
        `video (${formatExactDuration(video.duration)}) and audio (${formatExactDuration(audio.duration)}) durations ` +
        `differ by ${formatExactDuration(Math.abs(video.duration - audio.duration))}`
      );
    }
  }

  if (problems.length) {
    throw new Error("Completeness check failed: " + problems.join("; ") + ". The MP4 was not saved.");
  }

  const summary =
    `${total.toLocaleString()}/${total.toLocaleString()} segments · ` +
    `${formatExactDuration(Math.max(video.duration, audio.duration))} · ` +
    `video + audio OK`;
  return { audio, video, expected, tolerance, summary };
}

function log(message) {
  const el = $("log");
  const time = new Date().toLocaleTimeString([], { hour12: false });
  el.textContent += (el.textContent ? "\n" : "") + `[${time}] ${message}`;
  el.scrollTop = el.scrollHeight;
}

function abortError() {
  return new DOMException("Download cancelled.", "AbortError");
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function withTimeout(run, ms, outerSignal) {
  return new Promise((resolve, reject) => {
    if (outerSignal && outerSignal.aborted) {
      reject(abortError());
      return;
    }
    const local = new AbortController();
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
      fn(value);
    };
    const onOuterAbort = () => {
      local.abort();
      finish(reject, abortError());
    };
    const timer = setTimeout(() => {
      local.abort();
      finish(reject, new Error("Request timed out"));
    }, ms);
    if (outerSignal) outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    Promise.resolve()
      .then(() => run(local.signal))
      .then(
        (value) => finish(resolve, value),
        (err) => {
          if (outerSignal && outerSignal.aborted) finish(reject, abortError());
          else finish(reject, err);
        }
      );
  });
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// Fetcher: direct extension fetch first, relayed through the Scaler tab if needed
// ---------------------------------------------------------------------------
function createFetcher(tabId) {
  let directBroken = false;

  async function direct(url, responseType, signal, headers) {
    return withTimeout(async (localSignal) => {
      const init = { credentials: "include", cache: "no-store", signal: localSignal };
      if (headers && Object.keys(headers).length) init.headers = headers;
      const res = await fetch(url, init);
      if (!res.ok) {
        const err = new Error("HTTP " + res.status);
        err.status = res.status;
        throw err;
      }
      return responseType === "text" ? await res.text() : new Uint8Array(await res.arrayBuffer());
    }, ATTEMPT_TIMEOUT_MS, signal);
  }

  async function viaProxy(url, responseType, signal, headers) {
    if (!tabId) throw new Error("no Scaler tab available to relay the request");
    return withTimeout(async () => {
      let response;
      try {
        response = await browser.tabs.sendMessage(tabId, {
          type: "FETCH_PROXY",
          url,
          responseType,
          headers: headers || null,
        });
      } catch (e) {
        throw new Error("Scaler tab relay unavailable (is the Scaler tab still open?)");
      }
      if (!response) throw new Error("Scaler tab relay returned no response");
      if (!response.ok) {
        const err = new Error(response.error || ("HTTP " + (response.status || "?")));
        if (response.status) err.status = response.status;
        throw err;
      }
      if (responseType === "text") return response.data;
      return base64ToBytes(response.data);
    }, PROXY_TIMEOUT_MS, signal);
  }

  async function request(url, responseType, signal, headers) {
    responseType = responseType || "bytes";
    if (signal && signal.aborted) throw abortError();

    let directError = null;
    if (!directBroken) {
      try {
        return await direct(url, responseType, signal, headers);
      } catch (err) {
        if (signal && signal.aborted) throw abortError();
        directError = err;
      }
    }

    try {
      const result = await viaProxy(url, responseType, signal, headers);
      if (directError) directBroken = true;
      return result;
    } catch (relayError) {
      if (signal && signal.aborted) throw abortError();
      if (directBroken) directBroken = false;
      if (directError) {
        const combined = new Error(
          `direct fetch failed (${directError.message}); page relay failed (${relayError.message})`
        );
        if (directError.status) combined.status = directError.status;
        throw combined;
      }
      throw relayError;
    }
  }

  return { request };
}

// ---------------------------------------------------------------------------
// AES-128 decryption
// ---------------------------------------------------------------------------
function hexToBytes(value) {
  const clean = String(value || "").trim().replace(/^0x/i, "");
  if (!clean || clean.length % 2 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error("Invalid AES-128 IV in playlist");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function ivForSegment(segment) {
  if (segment.key.iv) {
    const iv = hexToBytes(segment.key.iv);
    if (iv.length !== 16) throw new Error("AES-128 IV must be 16 bytes");
    return iv;
  }
  const iv = new Uint8Array(16);
  let n = BigInt(segment.sequence);
  for (let i = 15; i >= 8; i--) {
    iv[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return iv;
}

async function keyFor(keyInfo, signal) {
  if (!keyInfo.uri) throw new Error("AES-128 key URI is missing");
  const cacheKey = keyInfo.uri;
  if (!keyCache.has(cacheKey)) {
    const promise = (async () => {
      const raw = await fetcher.request(cacheKey, "bytes", signal);
      return crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
    })();
    keyCache.set(cacheKey, promise);
    promise.catch(() => keyCache.delete(cacheKey));
  }
  return keyCache.get(cacheKey);
}

async function decryptAes128(data, segment, signal) {
  const key = await keyFor(segment.key, signal);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: ivForSegment(segment) },
      key,
      data
    );
    return new Uint8Array(plain);
  } catch (e) {
    throw new Error("AES-128 decryption failed");
  }
}

// ---------------------------------------------------------------------------
// MP4 assembler (MPEG-TS -> fMP4 via mux.js, or pass through fMP4 segments)
// ---------------------------------------------------------------------------
function fetchMapBytes(mapInfo, signal) {
  let headers = null;
  if (mapInfo.byterange && mapInfo.byterange.length) {
    const offset = mapInfo.byterange.offset || 0;
    headers = { Range: `bytes=${offset}-${offset + mapInfo.byterange.length - 1}` };
  }
  return fetcher.request(mapInfo.url, "bytes", signal, headers);
}

function createAssembler() {
  if (!window.MP4Assembler) {
    throw new Error("lib/mp4-assembler.js failed to load");
  }
  return window.MP4Assembler.create({ fetchMap: fetchMapBytes });
}

// ---------------------------------------------------------------------------
// Playlist analysis and UI rendering
// ---------------------------------------------------------------------------
function formatBandwidth(bw) {
  if (!bw) return "unknown bitrate";
  if (bw >= 1000000) return (bw / 1000000).toFixed(2).replace(/\.00$/, "") + " Mbps";
  return Math.round(bw / 1000) + " kbps";
}

function variantTitle(v) {
  const res = v.resolution ? `${v.resolution.width}×${v.resolution.height}` : "";
  return [res || "Quality", formatBandwidth(v.bandwidth)].filter(Boolean).join(" · ");
}

function variantDetail(v) {
  const bits = [];
  if (v.codecs) bits.push(v.codecs);
  if (v.audioGroup) bits.push((v.muxed ? "audio group " : "separate audio group ") + v.audioGroup);
  if (v.frameRate) bits.push(v.frameRate + " fps");
  if (v.url) bits.push(shortUrl(v.url));
  return bits.join(" · ");
}

function inspectMediaStatic(media) {
  const methods = new Set();
  let missingKeyUri = false;
  for (const seg of media.segments) {
    if (!seg.key || !seg.key.method || seg.key.method === "NONE") continue;
    const label = seg.key.keyFormat && seg.key.keyFormat !== "identity"
      ? `${seg.key.method} (${seg.key.keyFormat})`
      : seg.key.method;
    methods.add(label);
    if (seg.key.method === "AES-128" && !seg.key.uri) missingKeyUri = true;
  }
  return {
    methods: [...methods],
    missingKeyUri,
    hasMap: media.segments.some((s) => !!s.map),
    live: !media.endList,
  };
}

function validateMedia(media) {
  if (!media.segments.length) throw new Error("The media playlist contains no segments.");
  if (!media.endList) {
    throw new Error("This appears to be a live stream (the playlist has no #EXT-X-ENDLIST). Only recorded/VOD streams can be downloaded.");
  }
  const methods = new Set();
  for (const seg of media.segments) {
    if (!seg.key || !seg.key.method || seg.key.method === "NONE") continue;
    const format = seg.key.keyFormat || "identity";
    const label = format !== "identity" ? `${seg.key.method} (${format})` : seg.key.method;
    if (seg.key.method !== "AES-128" || format !== "identity") {
      throw new Error(`Unsupported encryption/DRM: ${label}. Only unencrypted or standard AES-128 HLS is supported.`);
    }
    if (!seg.key.uri) throw new Error("AES-128 key URI is missing from the playlist.");
    methods.add("AES-128");
  }
  return {
    encrypted: methods.has("AES-128"),
    hasMap: media.segments.some((s) => !!s.map),
  };
}

function setView(name) {
  const map = {
    loading: "loading-view",
    error: "error-view",
    setup: "setup-view",
    progress: "progress-view",
    done: "done-view",
  };
  for (const key of Object.keys(map)) {
    const el = $(map[key]);
    if (el) el.classList.toggle("hidden", key !== name);
  }
}

function showError(message) {
  $("error-text").textContent = message;
  setView("error");
}

function withExpiryHint(message) {
  if (/HTTP 40[13]\b|forbidden|access ?denied/i.test(message)) {
    return (
      message +
      "\n\nHint: Scaler/CloudFront signed links expire after a short time. Go back to the Scaler tab, " +
      "start or restart the recording, then click Download MP4 again to capture a fresh link."
    );
  }
  return message;
}

function setNote(text, kind) {
  const el = $("encryption-note");
  if (!text) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.className = "note" + (kind === "info" ? " info" : "");
  el.textContent = text;
  el.classList.remove("hidden");
}

function updateVariantSelection() {
  const items = $("variants").querySelectorAll(".variant-item");
  items.forEach((item, index) => {
    item.classList.toggle("selected", index === setup.selectedIndex);
  });
}

function makeVariantItem({ title, detail, checked, disabled, badges, onSelect }) {
  const item = document.createElement("label");
  item.className = "variant-item" + (checked ? " selected" : "") + (disabled ? " disabled" : "");

  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "quality";
  radio.checked = checked;
  radio.disabled = disabled;
  radio.addEventListener("change", () => {
    if (!disabled) onSelect();
  });

  const body = document.createElement("div");
  body.className = "variant-body";

  const titleRow = document.createElement("div");
  titleRow.className = "variant-title-row";

  const titleEl = document.createElement("span");
  titleEl.className = "variant-title";
  titleEl.textContent = title;
  titleRow.append(titleEl);

  for (const badge of badges || []) {
    const b = document.createElement("span");
    b.className = "badge" + (badge.kind ? " " + badge.kind : "");
    b.textContent = badge.text;
    titleRow.append(b);
  }

  const detailEl = document.createElement("div");
  detailEl.className = "variant-detail";
  detailEl.textContent = detail;

  body.append(titleRow, detailEl);
  item.append(radio, body);
  return item;
}

function renderSetup() {
  const container = $("variants");
  container.replaceChildren();
  $("start-btn").disabled = false;
  setup.blockedReason = null;

  if (!setup) return;

  if (setup.kind === "master") {
    const highest = setup.variants[0];
    $("stream-summary").textContent =
      `${setup.variants.length} variant${setup.variants.length === 1 ? "" : "s"} · max ${formatBandwidth(highest ? highest.bandwidth : 0)}`;

    const canPickAny = setup.muxedCount === 0;
    setup.variants.forEach((v, index) => {
      const disabled = !canPickAny && !v.muxed;
      const badges = [];
      if (index === 0) badges.push({ text: "Highest quality" });
      if (v.muxed) badges.push({ text: "Video + audio" });
      else badges.push({ text: "Video only", kind: "warn" });

      const item = makeVariantItem({
        title: variantTitle(v),
        detail: variantDetail(v),
        checked: index === setup.selectedIndex,
        disabled,
        badges,
        onSelect: () => {
          setup.selectedIndex = index;
          updateVariantSelection();
        },
      });
      container.append(item);
    });

    if (setup.muxedCount === 0) {
      setNote(
        "This master playlist only exposes separate audio/video renditions (no variant declares muxed AAC audio). " +
        "The downloader will try the selected stream, but if it turns out to have no audio track it will stop with an error instead of saving a silent video.",
        "warn"
      );
    } else if (setup.hasSeparateAudio) {
      setNote(
        "This playlist also lists a separate audio rendition. Muxed variants (video + audio in one stream) are preselected; " +
        "video-only variants are disabled so the saved MP4 always includes audio.",
        "info"
      );
    } else {
      setNote("", null);
    }
    return;
  }

  // Direct media playlist
  const media = setup.media;
  const info = inspectMediaStatic(media);
  $("stream-summary").textContent = `${media.segments.length} segment${media.segments.length === 1 ? "" : "s"}`;

  const badges = [{ text: "Source stream" }];
  if (info.methods.length === 0) badges.push({ text: "No encryption" });

  const item = makeVariantItem({
    title: "Captured playlist",
    detail: `${hostOf(setup.url)} · ${shortUrl(setup.url)}`,
    checked: true,
    disabled: false,
    badges,
    onSelect: () => {},
  });
  container.append(item);

  if (info.live) {
    setup.blockedReason = "Live streams are not supported.";
    $("start-btn").disabled = true;
    setNote("This playlist has no #EXT-X-ENDLIST, so it looks like an ongoing live stream rather than a recorded lecture. Only recordings/VOD can be downloaded.", "warn");
  } else if (info.methods.some((m) => m !== "AES-128")) {
    setup.blockedReason = "Unsupported encryption.";
    $("start-btn").disabled = true;
    setNote(`This playlist uses unsupported encryption/DRM: ${info.methods.join(", ")}. Only unencrypted or standard AES-128 HLS can be downloaded.`, "warn");
  } else if (info.methods.includes("AES-128")) {
    if (info.missingKeyUri) {
      setup.blockedReason = "Missing AES-128 key URI.";
      $("start-btn").disabled = true;
      setNote("The playlist declares AES-128 encryption but does not include a key URI.", "warn");
    } else {
      setNote("This stream uses standard AES-128 HLS encryption. Segments will be decrypted in your browser before being converted to MP4.", "info");
    }
  } else {
    setNote("", null);
  }
}

// ---------------------------------------------------------------------------
// Fetch segments and run the download
// ---------------------------------------------------------------------------
async function fetchSegment(segment, signal) {
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (signal.aborted) throw abortError();
    try {
      let headers = null;
      if (segment.byterange) {
        const start = segment.byterange.offset;
        const end = start + segment.byterange.length - 1;
        headers = { Range: `bytes=${start}-${end}` };
      }
      let data = await fetcher.request(segment.url, "bytes", signal, headers);
      if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
      if (!data.byteLength) throw new Error("empty segment");
      if (segment.key && segment.key.method === "AES-128") {
        data = await decryptAes128(data, segment, signal);
      }
      return data;
    } catch (err) {
      if (signal.aborted) throw abortError();
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        try {
          await sleep(600 * attempt, signal);
        } catch (e) {
          throw abortError();
        }
      }
    }
  }
  throw new Error(`segment ${segment.sequence + 1} failed after ${MAX_ATTEMPTS} attempts: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
}

function updateProgress(done, total, bytes, startedAt) {
  const pct = total ? Math.min(100, (done / total) * 100) : 0;
  $("progress-bar-inner").style.width = pct.toFixed(2) + "%";
  $("progress-pct").textContent = Math.floor(pct) + "%";
  $("progress-title").textContent = `Downloading ${done.toLocaleString()} / ${total.toLocaleString()} segments`;
  const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
  const speed = bytes / elapsed;
  const eta = done > 0 ? ((total - done) * elapsed) / done : Infinity;
  $("progress-stats").textContent =
    `${formatBytes(bytes)} downloaded · ${formatBytes(speed)}/s · ETA ${formatDuration(eta)}`;
}

function qualityLabelFor(chosen) {
  if (chosen && chosen.resolution) return `${chosen.resolution.height}p`;
  if (chosen && chosen.bandwidth) return `${Math.round(chosen.bandwidth / 1000)}kbps`;
  return "";
}

async function runDownload(media, chosen, info, run) {
  const signal = run.controller.signal;
  const segments = media.segments;
  const startedAt = Date.now();
  let downloadedBytes = 0;
  let processed = 0;

  setView("progress");
  $("progress-bar-inner").style.width = "0%";
  $("progress-pct").textContent = "0%";
  $("progress-title").textContent = "Preparing…";
  $("progress-stats").textContent = "Starting download…";

  log(`Downloading ${segments.length} segments${chosen && chosen.resolution ? ` at ${chosen.resolution.width}×${chosen.resolution.height}` : ""}…`);
  if (info.encrypted) log("Encryption: AES-128 (decrypting in browser).");
  else log("Encryption: none.");
  log(info.hasMap ? "Container: fragmented MP4 (init segment + media segments)." : "Container: MPEG-TS (will be transmuxed to MP4 with mux.js).");

  const assembler = createAssembler();
  const pending = new Map();
  let nextStart = 0;

  function startOne() {
    const index = nextStart++;
    const promise = fetchSegment(segments[index], signal).then(
      (data) => ({ ok: true, data }),
      (err) => ({ ok: false, err })
    );
    pending.set(index, promise);
  }

  while (nextStart < segments.length && pending.size < CONCURRENCY) startOne();

  try {
    for (let i = 0; i < segments.length; i++) {
      if (signal.aborted) throw abortError();
      if (!pending.has(i)) {
        while (!pending.has(i) && nextStart < segments.length) startOne();
      }
      const promise = pending.get(i);
      if (!promise) throw new Error(`Internal scheduling error at segment ${i + 1}`);
      const result = await promise;
      pending.delete(i);
      if (!result.ok) throw result.err;
      if (signal.aborted) throw abortError();

      await assembler.pushSegment(result.data, segments[i], signal);
      downloadedBytes += result.data.byteLength;
      processed++;
      updateProgress(processed, segments.length, downloadedBytes, startedAt);
      while (nextStart < segments.length && pending.size < CONCURRENCY) startOne();
    }

    $("progress-title").textContent = "Repacking MP4…";
    $("progress-stats").textContent = "Converting media fragments into a standard MP4…";
    await yieldToUi();
    if (signal.aborted) throw abortError();
    assembler.finish();
  } catch (err) {
    // Stop any in-flight fetches.
    for (const promise of pending.values()) promise.catch(() => {});
    try { run.controller.abort(); } catch (e) { /* ignore */ }
    throw err;
  }

  const result = assembler.getResult();
  if (!result.parts.length) {
    throw new Error("The transmuxer produced no MP4 data. The stream may use an unsupported codec or container.");
  }
  if (!result.hasAudio) {
    try { result.release(); } catch (e) { /* ignore */ }
    throw new Error(
      "No audio track was found in this stream, so a silent MP4 was not saved. " +
      "This Scaler stream likely uses a separate audio rendition (video-only variant + audio playlist), which this version does not merge."
    );
  }

  let verification;
  try {
    verification = verifyResult(result, segments, processed);
  } catch (err) {
    try { result.release(); } catch (e) { /* ignore */ }
    throw err;
  }
  log(`Verified: ${verification.summary}.`);
  if (verification.video && verification.audio) {
    log(
      `Streams: video ${formatExactDuration(verification.video.duration)} ` +
      `(${verification.video.syncSampleCount.toLocaleString()} keyframes), ` +
      `audio ${formatExactDuration(verification.audio.duration)} · standard MP4.`
    );
  } else if (verification.audio) {
    log(`Streams: audio ${formatExactDuration(verification.audio.duration)} · standard MP4.`);
  }

  $("progress-title").textContent = "Building MP4…";
  $("progress-pct").textContent = "100%";
  $("progress-bar-inner").style.width = "100%";
  $("progress-stats").textContent = "Assembling final file…";
  await yieldToUi();

  const blob = new Blob(result.parts, { type: "video/mp4" });
  try { result.release(); } catch (e) { /* ignore */ }
  log(`MP4 built: ${formatBytes(blob.size)}${result.hasVideo ? " (video + audio)" : " (audio)"}, standard non-fragmented MP4.`);

  const quality = qualityLabelFor(chosen);
  const base = sanitizeFileBase(displayTitle);
  const filename = `Scaler/${base}${quality ? " - " + quality : ""}.mp4`;

  log(`Saving as ${filename}…`);
  let saved;
  try {
    saved = await saveBlob(blob, filename);
  } catch (err) {
    throw new Error("Could not save the MP4: " + (err && err.message ? err.message : err));
  }
  showDone(saved, blob.size, filename, verification.summary);
}

async function saveBlob(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  let downloadId;
  try {
    downloadId = await browser.downloads.download({
      url: blobUrl,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
  } catch (err) {
    URL.revokeObjectURL(blobUrl);
    // Fallback: anchor download directly to the Downloads folder.
    log("Downloads API could not be used (" + (err && err.message ? err.message : err) + "); falling back to browser save.");
    const flatName = String(filename).split("/").pop();
    const anchorUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = anchorUrl;
    anchor.download = flatName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(anchorUrl), 120000);
    return { downloadId: null, filename: flatName, fallback: true };
  }

  const item = await waitForDownload(downloadId, blobUrl);
  return { downloadId, filename: item.filename || filename, fallback: false };
}

function waitForDownload(downloadId, blobUrl) {
  return new Promise((resolve, reject) => {
    let done = false;
    let pollTimer = null;

    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(pollTimer);
      browser.downloads.onChanged.removeListener(onChanged);
      try { URL.revokeObjectURL(blobUrl); } catch (e) { /* ignore */ }
      fn(value);
    };

    function onChanged(delta) {
      if (!delta || delta.id !== downloadId) return;
      if (delta.state && delta.state.current === "complete") {
        browser.downloads.search({ id: downloadId }).then(
          (items) => finish(resolve, (items && items[0]) || {}),
          () => finish(resolve, {})
        );
      } else if (delta.state && delta.state.current === "interrupted") {
        const error = delta.error && delta.error.current ? delta.error.current : "unknown error";
        finish(reject, new Error("Saving the file was interrupted: " + error));
      }
    }

    async function poll() {
      if (done) return;
      try {
        const items = await browser.downloads.search({ id: downloadId });
        const item = items && items[0];
        if (item) {
          if (item.state === "complete") return finish(resolve, item);
          if (item.state === "interrupted") {
            return finish(reject, new Error("Saving the file was interrupted: " + (item.error || "unknown error")));
          }
        }
      } catch (e) { /* ignore */ }
      pollTimer = setTimeout(poll, 500);
    }

    browser.downloads.onChanged.addListener(onChanged);
    pollTimer = setTimeout(poll, 500);
  });
}

function showDone(saved, size, attemptedFilename, verificationSummary) {
  lastDownload = saved;
  const location = saved && saved.filename ? saved.filename : attemptedFilename;
  $("done-detail").textContent =
    `Saved to: ${location} · ${formatBytes(size)}` +
    (verificationSummary ? ` · Verified: ${verificationSummary}` : "");
  $("show-folder-btn").disabled = !(saved && saved.downloadId != null);
  if (saved && saved.fallback) {
    $("done-detail").textContent += " (Saved directly in your Downloads folder.)";
  }
  log("Done. " + location);
  setView("done");
}

// ---------------------------------------------------------------------------
// Start / cancel / init
// ---------------------------------------------------------------------------
async function onStart() {
  if (!setup || activeRun) return;
  if (setup.blockedReason) return;

  const run = { controller: new AbortController(), cancelled: false };
  activeRun = run;
  keyCache = new Map();
  $("start-btn").disabled = true;
  $("cancel-btn").disabled = false;
  $("cancel-btn").textContent = "Cancel";

  try {
    const signal = run.controller.signal;
    let media;
    let chosen = null;

    if (setup.kind === "master") {
      chosen = setup.variants[setup.selectedIndex];
      if (!chosen) throw new Error("No quality selected.");
      if (!chosen.muxed) log("Note: selected variant is marked video-only; attempting anyway.");
      log(`Fetching media playlist: ${shortUrl(chosen.url)}`);
      const text = await fetcher.request(chosen.url, "text", signal);
      media = HLSParser.parseMedia(text, chosen.url);
      log(`Selected: ${variantTitle(chosen)}${chosen.codecs ? " · " + chosen.codecs : ""}`);
    } else {
      media = setup.media;
    }

    const info = validateMedia(media);
    await runDownload(media, chosen, info, run);
  } catch (err) {
    if (run.cancelled) {
      log("Cancelled.");
      setView("setup");
    } else {
      const message = err && err.message ? err.message : String(err);
      log("Error: " + message);
      showError(withExpiryHint("Download failed: " + message));
    }
  } finally {
    activeRun = null;
    $("start-btn").disabled = false;
    $("cancel-btn").disabled = false;
    $("cancel-btn").textContent = "Cancel";
  }
}

function onCancel() {
  if (!activeRun) return;
  activeRun.cancelled = true;
  $("cancel-btn").disabled = true;
  $("cancel-btn").textContent = "Cancelling…";
  try {
    activeRun.controller.abort();
  } catch (e) { /* ignore */ }
}

async function init() {
  setup = null;
  activeRun = null;
  lastDownload = null;
  keyCache = new Map();

  $("video-title").textContent = displayTitle;
  $("source-info").textContent = initialUrl
    ? `Stream host: ${hostOf(initialUrl)}${pageUrl ? " · Page: " + hostOf(pageUrl) : ""}`
    : "";
  document.title = `${displayTitle} — ScalerBuddy for Firefox`;

  if (!initialUrl) {
    showError("No stream URL was provided. Open this page from the extension popup or the Download MP4 button on a Scaler page after starting the video.");
    return;
  }

  if (!fetcher) fetcher = createFetcher(sourceTabId);

  setView("loading");
  $("loading-text").textContent = "Reading playlist…";
  log(`Opening playlist ${shortUrl(initialUrl)} from ${hostOf(initialUrl)}…`);

  try {
    const text = await fetcher.request(initialUrl, "text");
    if (HLSParser.isMaster(text)) {
      const master = HLSParser.parseMaster(text, initialUrl);
      if (!master.variants.length) throw new Error("The master playlist lists no playable variants.");

      const hasSeparateAudio = master.audioRenditions.some((r) => !!r.uri);
      const variants = master.variants
        .map((v) => ({
          ...v,
          muxed: !hasSeparateAudio || /mp4a/i.test(v.codecs || ""),
        }))
        .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));

      const muxedVariants = variants.filter((v) => v.muxed);
      const preferred = (muxedVariants.length ? muxedVariants : variants)[0];

      setup = {
        kind: "master",
        master,
        variants,
        hasSeparateAudio,
        muxedCount: muxedVariants.length,
        selectedIndex: variants.indexOf(preferred),
        url: initialUrl,
        blockedReason: null,
      };
      log(`Master playlist: ${variants.length} variant(s), ${hasSeparateAudio ? "separate audio rendition declared" : "audio muxed in variants"}.`);
      renderSetup();
    } else if (HLSParser.isMedia(text)) {
      const media = HLSParser.parseMedia(text, initialUrl);
      setup = {
        kind: "media",
        media,
        url: initialUrl,
        selectedIndex: 0,
        blockedReason: null,
      };
      log(`Media playlist: ${media.segments.length} segments.`);
      renderSetup();
    } else {
      throw new Error("This URL is not a master or media HLS playlist (missing EXT-X-STREAM-INF / EXTINF).");
    }
    setView("setup");
    // Optional automation hook: &autostart=1 starts the preselected quality
    // immediately (used for end-to-end testing with web-ext).
    if (query.get("autostart") === "1" && !setup.blockedReason) {
      setTimeout(() => { onStart(); }, 0);
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    log("Playlist error: " + message);
    showError(
      "Could not read the playlist: " + message +
      "\n\nThe signed stream URL may have expired. Replay the recording on Scaler and click the Download MP4 pill again."
    );
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
$("start-btn").addEventListener("click", onStart);
$("cancel-btn").addEventListener("click", onCancel);
$("retry-btn").addEventListener("click", () => {
  init();
});
$("another-btn").addEventListener("click", () => {
  if (setup) {
    setView("setup");
    renderSetup();
  } else {
    init();
  }
});
$("show-folder-btn").addEventListener("click", () => {
  if (lastDownload && lastDownload.downloadId != null) {
    browser.downloads.show(lastDownload.downloadId).catch(() => {});
  }
});

window.addEventListener("beforeunload", (event) => {
  if (activeRun && !activeRun.cancelled) {
    event.preventDefault();
    event.returnValue = "";
  }
});

init();
