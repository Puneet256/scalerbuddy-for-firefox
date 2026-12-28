/*
 * ScalerBuddy for Firefox - background download engine.
 *
 * Runs entirely in the extension background page (no tab needed):
 *   playlist -> highest-quality variant -> parallel segment download ->
 *   AES-128 decrypt -> mux.js TS->fMP4 -> standard MP4 repack -> completeness
 *   verification -> Blob -> browser.downloads.
 *
 * It uses the same lib/ modules as the optional downloader.html page:
 *   HLSParser, muxjs, MP4Remux, MP4Assembler.
 *
 * Exposes `ScalerEngine` in the browser and `module.exports` in Node
 * (pure helpers are exported for unit tests).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(root);
  } else {
    root.ScalerEngine = factory(root);
  }
})(typeof self !== "undefined" ? self : this, function (root) {
  "use strict";

  const G = typeof globalThis !== "undefined" ? globalThis : root;
  const CONCURRENCY = 6;
  const MAX_ATTEMPTS = 3;
  const ATTEMPT_TIMEOUT_MS = 45000;
  const PROXY_TIMEOUT_MS = 60000;

  // -------------------------------------------------------------------------
  // Pure helpers (also exported for tests)
  // -------------------------------------------------------------------------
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

  function deriveTitle(title, url) {
    let t = String(title || "").trim();
    const stripped = t.replace(/\s*[|\-–—]\s*Scaler\s*$/i, "").trim();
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

  function qualityLabelFor(chosen) {
    if (chosen && chosen.resolution && chosen.resolution.height) return `${chosen.resolution.height}p`;
    if (chosen && chosen.bandwidth) return `${Math.round(chosen.bandwidth / 1000)}kbps`;
    return "";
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

  /**
   * Pick the highest-bandwidth muxed variant from a master playlist. When a
   * master declares a separate audio rendition, variants without muxed AAC
   * audio are skipped if any muxed variant exists.
   */
  function chooseHighestVariant(master) {
    const variants = (master && Array.isArray(master.variants)) ? master.variants : [];
    if (!variants.length) throw new Error("The master playlist lists no playable variants.");
    const audioRenditions = Array.isArray(master.audioRenditions) ? master.audioRenditions : [];
    const hasSeparateAudio = audioRenditions.some((r) => !!(r && r.uri));
    const ranked = variants
      .map((v) => ({
        ...v,
        muxed: !hasSeparateAudio || /mp4a/i.test(v.codecs || ""),
      }))
      .sort((a, b) => {
        const bw = (b.bandwidth || 0) - (a.bandwidth || 0);
        if (bw) return bw;
        const aHeight = (a.resolution && a.resolution.height) || 0;
        const bHeight = (b.resolution && b.resolution.height) || 0;
        return bHeight - aHeight;
      });
    const muxed = ranked.filter((v) => v.muxed);
    const pool = muxed.length ? muxed : ranked;
    const variant = pool[0];
    return { variant, hasSeparateAudio, muxedCount: muxed.length, muxed: variant.muxed, variants: ranked };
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
    // Small A/V drift is normal (AAC priming/padding, encoder delay, EXTINF
    // rounding). Keep a minimum floor but scale with duration; cap so very long
    // recordings don't get an unreasonably loose pass.
    const tolerance = Math.max(2, Math.min(15, expected * 0.005));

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
      if (video && audio) {
        const avDelta = Math.abs(video.duration - audio.duration);
        // Audio/video mux drift tolerance is slightly looser than playlist-vs-track
        // tolerance because AAC frame padding commonly makes audio a bit longer.
        const avTolerance = Math.max(tolerance, 3);
        if (avDelta > avTolerance) {
          problems.push(
            `video (${formatExactDuration(video.duration)}) and audio (${formatExactDuration(audio.duration)}) durations ` +
            `differ by ${formatExactDuration(avDelta)}`
          );
        }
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

  // -------------------------------------------------------------------------
  // Runtime helpers
  // -------------------------------------------------------------------------
  function abortError() {
    return new G.DOMException("Download cancelled.", "AbortError");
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
      const local = new G.AbortController();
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

  function toUint8(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(value || 0);
  }

  function textToBytes(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(String(text || ""));
    const s = String(text || "");
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }

  function describeUrlForError(url) {
    try {
      const u = new URL(String(url));
      const tail = (u.pathname || "/").split("/").filter(Boolean).slice(-2).join("/");
      return u.host + (tail ? "/" + tail : u.pathname || "/");
    } catch (e) {
      return String(url || "").slice(0, 120);
    }
  }

  function sniffResponse(data, contentType, isText) {
    const ct = String(contentType || "").toLowerCase();
    if (isText) {
      const text = String(data || "");
      const head = text.trim().slice(0, 300);
      const lower = head.toLowerCase();
      const looksHtml = /text\/html|application\/xhtml\+xml/.test(ct) || /^<!doctype html|^<html\b|^<head\b|^<body\b/.test(lower);
      const looksJson = /json/.test(ct) || /^[{\[]/.test(head);
      const looksXml = /xml/.test(ct) || /^<\?xml\b/.test(lower);
      let kind = "text";
      if (looksHtml) kind = "html";
      else if (looksJson) kind = "json";
      else if (looksXml) kind = "xml";
      return { kind, preview: head.slice(0, 120).replace(/\s+/g, " ").trim() };
    }
    const bytes = toUint8(data);
    if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8] || 63, bytes[9] || 63, bytes[10] || 63, bytes[11] || 63).replace(/[^\x20-\x7e]/g, "?");
      return { kind: "mp4", preview: "ftyp " + brand };
    }
    if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return { kind: "webm", preview: "EBML" };
    }
    const head = Array.from(bytes.slice(0, 96));
    const textish = head.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
    if (textish) {
      const text = String.fromCharCode.apply(null, head).trim();
      const lower = text.toLowerCase();
      if (/^<!doctype html|^<html\b|^<head\b|^<body\b/.test(lower)) return { kind: "html", preview: text.slice(0, 120).replace(/\s+/g, " ") };
      if (/^[{\[]/.test(text)) return { kind: "json", preview: text.slice(0, 120).replace(/\s+/g, " ") };
      return { kind: "text", preview: text.slice(0, 120).replace(/\s+/g, " ") };
    }
    return { kind: "binary", preview: "non-text bytes" };
  }

  function yieldToUi() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  // -------------------------------------------------------------------------
  // Fetcher: direct background fetch first, relayed through the Scaler tab if
  // the CDN needs the page's cookies/referer/CORS context.
  // -------------------------------------------------------------------------
  function createFetcher(tabId, browserApi, fetchFn) {
    let directBroken = false;

    function attachMeta(err, meta) {
      if (!err || typeof err !== "object" || !meta) return err;
      if (meta.status != null && err.status == null) err.status = meta.status;
      if (meta.contentType) err.contentType = meta.contentType;
      if (meta.finalUrl) err.finalUrl = meta.finalUrl;
      if (meta.via) err.via = meta.via;
      return err;
    }

    async function direct(url, responseType, signal, headers) {
      return withTimeout(async (localSignal) => {
        const init = { credentials: "include", cache: "no-store", signal: localSignal };
        if (headers && Object.keys(headers).length) init.headers = headers;
        const res = await fetchFn(url, init);
        const contentType = res && res.headers && typeof res.headers.get === "function"
          ? (res.headers.get("content-type") || "")
          : "";
        const finalUrl = (res && res.url) || url;
        if (!res.ok) {
          const err = new Error("HTTP " + res.status);
          err.status = res.status;
          err.contentType = contentType;
          err.finalUrl = finalUrl;
          err.via = "direct";
          throw err;
        }
        let data;
        if (responseType === "text") {
          data = await res.text();
        } else if (typeof res.arrayBuffer === "function") {
          data = new Uint8Array(await res.arrayBuffer());
        } else if (typeof res.text === "function") {
          // Minimal fetch mocks (and non-standard responses) may expose text only.
          data = textToBytes(await res.text());
        } else {
          throw new Error("fetch response has no readable body");
        }
        return { data, status: res.status, contentType, finalUrl, via: "direct" };
      }, ATTEMPT_TIMEOUT_MS, signal);
    }

    async function viaProxy(url, responseType, signal, headers) {
      if (!tabId) throw new Error("no Scaler tab available to relay the request");
      return withTimeout(async () => {
        let response;
        try {
          response = await browserApi.tabs.sendMessage(tabId, {
            type: "FETCH_PROXY",
            url,
            responseType,
            headers: headers || null,
          });
        } catch (e) {
          const err = new Error("Scaler tab relay unavailable (is the Scaler tab still open?)");
          err.via = "relay";
          throw err;
        }
        if (!response) {
          const err = new Error("Scaler tab relay returned no response");
          err.via = "relay";
          throw err;
        }
        const contentType = response.contentType || "";
        const finalUrl = response.finalUrl || url;
        if (!response.ok) {
          const err = new Error(response.error || ("HTTP " + (response.status || "?")));
          if (response.status) err.status = response.status;
          err.contentType = contentType;
          err.finalUrl = finalUrl;
          err.via = "relay";
          throw err;
        }
        const data = responseType === "text"
          ? response.data
          : (response.encoding === "base64" ? base64ToBytes(response.data) : textToBytes(response.data));
        return {
          data,
          status: response.status || 200,
          contentType,
          finalUrl,
          via: "relay",
        };
      }, PROXY_TIMEOUT_MS, signal);
    }

    async function requestWithMeta(url, responseType, signal, headers, options) {
      responseType = responseType || "bytes";
      options = options || {};
      const accept = typeof options.accept === "function" ? options.accept : null;
      if (signal && signal.aborted) throw abortError();

      let directError = null;
      let directBad = null;
      if (!directBroken) {
        try {
          const result = await direct(url, responseType, signal, headers);
          if (!accept || accept(result)) return result;
          // Direct returned 200 but the caller rejected the payload (e.g. HTML
          // instead of an HLS playlist). Try the page relay before failing.
          directBad = result;
        } catch (err) {
          if (signal && signal.aborted) throw abortError();
          directError = err;
        }
      }

      try {
        const result = await viaProxy(url, responseType, signal, headers);
        if (directError || directBad) directBroken = !!directError;
        if (accept && !accept(result)) {
          // Relay also returned an unacceptable payload; prefer the relay
          // diagnostic but keep the direct one for debugging.
          const bad = result;
          bad.directBad = directBad;
          return bad;
        }
        if (directError) directBroken = true;
        return result;
      } catch (relayError) {
        if (signal && signal.aborted) throw abortError();
        if (directBroken) directBroken = false;
        if (directBad) {
          // Relay failed but we do have a direct 200 response; surface it so
          // the caller can produce a specific diagnostic.
          directBad.relayError = relayError;
          return directBad;
        }
        if (directError) {
          const combined = new Error(
            `direct fetch failed (${directError.message}); page relay failed (${relayError.message})`
          );
          if (directError.status) combined.status = directError.status;
          combined.contentType = directError.contentType || relayError.contentType || "";
          combined.finalUrl = directError.finalUrl || relayError.finalUrl || url;
          combined.directError = directError;
          combined.relayError = relayError;
          throw combined;
        }
        throw relayError;
      }
    }

    async function request(url, responseType, signal, headers) {
      const res = await requestWithMeta(url, responseType, signal, headers);
      return res.data;
    }

    return { request, requestWithMeta };
  }

  // -------------------------------------------------------------------------
  // AES-128 decryption
  // -------------------------------------------------------------------------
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

  function makeAesDecryptor(fetcher, cryptoApi) {
    const keyCache = new Map();

    async function keyFor(keyInfo, signal) {
      if (!keyInfo.uri) throw new Error("AES-128 key URI is missing");
      const cacheKey = keyInfo.uri;
      if (!keyCache.has(cacheKey)) {
        const promise = (async () => {
          const raw = await fetcher.request(cacheKey, "bytes", signal);
          return cryptoApi.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
        })();
        keyCache.set(cacheKey, promise);
        promise.catch(() => keyCache.delete(cacheKey));
      }
      return keyCache.get(cacheKey);
    }

    return async function decryptAes128(data, segment, signal) {
      const key = await keyFor(segment.key, signal);
      try {
        const plain = await cryptoApi.subtle.decrypt(
          { name: "AES-CBC", iv: ivForSegment(segment) },
          key,
          data
        );
        return new Uint8Array(plain);
      } catch (e) {
        throw new Error("AES-128 decryption failed");
      }
    };
  }

  // -------------------------------------------------------------------------
  // Saving via browser.downloads
  // -------------------------------------------------------------------------
  function waitForDownload(browserApi, downloadId, blobUrl) {
    const URL_ = G.URL;
    return new Promise((resolve, reject) => {
      let done = false;
      let pollTimer = null;

      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(pollTimer);
        browserApi.downloads.onChanged.removeListener(onChanged);
        try { URL_.revokeObjectURL(blobUrl); } catch (e) { /* ignore */ }
        fn(value);
      };

      function onChanged(delta) {
        if (!delta || delta.id !== downloadId) return;
        if (delta.state && delta.state.current === "complete") {
          browserApi.downloads.search({ id: downloadId }).then(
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
          const items = await browserApi.downloads.search({ id: downloadId });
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

      browserApi.downloads.onChanged.addListener(onChanged);
      pollTimer = setTimeout(poll, 500);
    });
  }

  async function saveBlob(browserApi, blob, filename) {
    const URL_ = G.URL;
    const blobUrl = URL_.createObjectURL(blob);
    let downloadId;
    try {
      downloadId = await browserApi.downloads.download({
        url: blobUrl,
        filename,
        conflictAction: "uniquify",
        saveAs: false,
      });
    } catch (err) {
      URL_.revokeObjectURL(blobUrl);
      throw new Error("Could not save the MP4: " + (err && err.message ? err.message : err));
    }
    const item = await waitForDownload(browserApi, downloadId, blobUrl);
    return { downloadId, filename: (item && item.filename) || filename };
  }

  // -------------------------------------------------------------------------
  // Download orchestration
  // -------------------------------------------------------------------------
  function report(progress, update) {
    if (typeof progress !== "function") return;
    try { progress(update); } catch (e) { /* UI callbacks must not break downloads */ }
  }

  /**
   * When a lecture is split into several parts, each part can in theory have a
   * different quality ladder. Merging losslessly requires the same resolution
   * (and codec settings) in every part, so pick the highest resolution that is
   * available in all parts when their own top picks differ. Returns one variant
   * per picked playlist, or null when no common resolution exists.
   */
  function chooseCommonVariants(parts) {
    if (!Array.isArray(parts) || !parts.length) return null;
    const pools = parts.map((picked) => {
      if (!picked || !Array.isArray(picked.variants) || !picked.variants.length) return null;
      const muxed = picked.variants.filter((v) => v && v.muxed);
      return picked.muxedCount > 0 && muxed.length ? muxed : picked.variants;
    });
    if (pools.some((pool) => !pool)) return null;
    const heightOf = (v) => (v && v.resolution && v.resolution.height) || 0;
    const firstHeights = [...new Set(pools[0].map(heightOf).filter((h) => h > 0))];
    const common = firstHeights.filter((h) => pools.every((pool) => pool.some((v) => heightOf(v) === h)));
    if (!common.length) return null;
    const targetHeight = Math.max(...common);
    return pools.map((pool) => {
      const matches = pool
        .filter((v) => heightOf(v) === targetHeight)
        .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      return matches[0];
    });
  }

  function partError(label, err, signal) {
    if (signal && signal.aborted) return abortError();
    if (!label) return err;
    const message = err && err.message ? err.message : String(err);
    const clean = label.trim();
    if (!message.startsWith(clean) && !message.startsWith(label)) {
      const wrapped = new Error(label + message);
      if (err && err.status) wrapped.status = err.status;
      return wrapped;
    }
    return err;
  }

  function loadRemuxModule(options) {
    if (options.remuxModule) return options.remuxModule;
    if (G.MP4Remux) return G.MP4Remux;
    try {
      if (typeof module === "object" && module.exports && typeof require === "function") {
        return require("./mp4-remux.js");
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /**
   * download({ playlistUrl, parts?, tabId, title, pageUrl, signal, onProgress, onLog, browser?, fetch? })
   * Always resolves the highest-quality muxed variant when the URL is a master
   * playlist. With `parts` (multiple Scaler recordings), every part is
   * downloaded and merged losslessly into one standard MP4. Saves the result to
   * Downloads/Scaler/ via browser.downloads.
   */
  async function download(options) {
    options = options || {};
    const browserApi = options.browser || G.browser;
    const fetchFn = options.fetch || ((...args) => G.fetch(...args));
    const cryptoApi = options.crypto || G.crypto;
    const HLSParser = options.hlsParser || G.HLSParser;
    const MP4Assembler = options.assemblerModule || G.MP4Assembler;
    const BlobCtor = options.Blob || G.Blob;
    // Always have a real AbortSignal: the segment fetch/sleep and retry paths
    // read .aborted directly.
    const signal = options.signal || new G.AbortController().signal;
    const tabId = options.tabId;
    const partInputs = Array.isArray(options.parts)
      ? options.parts.map((p) => (typeof p === "string" ? p : (p && p.url))).filter(Boolean)
      : [];
    const playlistUrls = partInputs.length ? partInputs : (options.playlistUrl ? [options.playlistUrl] : []);
    const multiPart = playlistUrls.length > 1;
    const log = typeof options.onLog === "function" ? options.onLog : () => {};
    const progress = options.onProgress;
    const saver = options.saveBlob || saveBlob;

    if (!playlistUrls.length) throw new Error("No stream URL was provided.");
    if (!HLSParser) throw new Error("HLS parser failed to load (lib/hls-parser.js)");
    const remuxModule = multiPart ? loadRemuxModule(options) : null;

    report(progress, {
      status: "preparing",
      percent: 0,
      processed: 0,
      total: 0,
      downloadedBytes: 0,
      message: "Reading playlist…",
      detail: multiPart
        ? `Reading ${playlistUrls.length} recording parts`
        : "Selecting highest quality automatically",
    });

    const fetcher = createFetcher(tabId, browserApi, fetchFn);
    const decryptAes128 = makeAesDecryptor(fetcher, cryptoApi);

    function makePlaylistError(url, label, response) {
      const sniff = sniffResponse(response.data, response.contentType, true);
      const text = String(response.data || "");
      const looksM3u8 = /^\s*#EXTM3U\b/i.test(text);
      const urlLabel = describeUrlForError(url);
      const finalLabel = response.finalUrl && response.finalUrl !== url
        ? describeUrlForError(response.finalUrl)
        : "";
      let message = `${label}This URL is not a master or media HLS playlist (missing EXT-X-STREAM-INF / EXTINF).`;
      message += ` Fetched ${urlLabel}`;
      if (finalLabel) message += ` (final: ${finalLabel})`;
      if (response.status) message += ` · HTTP ${response.status}`;
      if (response.contentType) message += ` · Content-Type: ${response.contentType}`;
      message += ` · body: ${sniff.kind}${sniff.preview ? ` (${sniff.preview})` : ""}.`;
      if (sniff.kind === "mp4") {
        message += " This recording part is a direct MP4 file, not an HLS playlist. The downloader cannot merge direct-MP4 parts yet.";
      } else if (sniff.kind === "html" || sniff.kind === "json" || sniff.kind === "xml") {
        message += " The server returned a page/data response instead of an M3U8 playlist. The signed recording URL may be expired or require the Scaler page session.";
      } else if (looksM3u8) {
        message += " The response starts with #EXTM3U but is missing playlist tags expected by this downloader.";
      } else {
        message += " The recording URL did not return an HLS playlist.";
      }
      const err = new Error(message);
      err.status = response.status;
      err.contentType = response.contentType;
      err.finalUrl = response.finalUrl || url;
      err.sniffKind = sniff.kind;
      return err;
    }

    function bytesToMaybeText(bytes) {
      const b = toUint8(bytes);
      // Heuristic: HLS playlists are small-ish UTF-8 text starting with #EXTM3U.
      const max = Math.min(b.length, 512 * 1024);
      let textish = true;
      for (let i = 0; i < max; i++) {
        const c = b[i];
        if (c === 0) { textish = false; break; }
      }
      if (!textish) return null;
      try {
        if (typeof TextDecoder !== "undefined") return new TextDecoder("utf-8").decode(b);
      } catch (e) { /* ignore */ }
      // Fallback for older environments: decode as latin1-ish.
      let out = "";
      const chunk = 0x8000;
      for (let i = 0; i < b.length; i += chunk) {
        out += String.fromCharCode.apply(null, b.subarray(i, Math.min(b.length, i + chunk)));
      }
      return out;
    }

    function isLikelyMp4(bytes) {
      const b = toUint8(bytes);
      return b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
    }

    async function fetchPlaylistOrFile(url, label) {
      let response;
      try {
        response = await fetcher.requestWithMeta(url, "bytes", signal, null, {
          accept: (res) => {
            const b = toUint8(res.data);
            if (isLikelyMp4(b)) return true;
            const text = bytesToMaybeText(b);
            return !!(text && (HLSParser.isMaster(text) || HLSParser.isMedia(text)));
          },
        });
      } catch (err) {
        throw partError(label, err, signal);
      }
      const bytes = toUint8(response.data);
      if (isLikelyMp4(bytes)) {
        return { kind: "mp4", bytes, response };
      }
      const text = bytesToMaybeText(bytes);
      if (text && (HLSParser.isMaster(text) || HLSParser.isMedia(text))) {
        return { kind: HLSParser.isMaster(text) ? "master" : "media", text, response };
      }
      // Provide text diagnostic when possible.
      const diag = text != null ? { ...response, data: text } : { ...response, data: "" };
      throw partError(label, makePlaylistError(url, label, diag), signal);
    }

    async function fetchPlaylistText(url, label) {
      const fetched = await fetchPlaylistOrFile(url, label);
      if (fetched.kind === "mp4") {
        const sniff = sniffResponse(fetched.bytes, fetched.response.contentType, false);
        const urlLabel = describeUrlForError(url);
        const err = new Error(
          `${label}This recording part is a direct MP4 file (${urlLabel}), not an HLS playlist. ` +
          `HTTP ${fetched.response.status || 200}${fetched.response.contentType ? ` ? Content-Type: ${fetched.response.contentType}` : ""}` +
          ` ? body: ${sniff.kind}${sniff.preview ? ` (${sniff.preview})` : ""}.`
        );
        err.status = fetched.response.status;
        err.contentType = fetched.response.contentType;
        err.finalUrl = fetched.response.finalUrl || url;
        err.sniffKind = "mp4";
        throw partError(label, err, signal);
      }
      return { text: fetched.text, response: fetched.response };
    }

    function pickFromMaster(masterUrl, masterText, label) {
      const master = HLSParser.parseMaster(masterText, masterUrl);
      const picked = chooseHighestVariant(master);
      const chosenVariant = picked.variant;
      const quality = chosenVariant.resolution
        ? `${chosenVariant.resolution.width}×${chosenVariant.resolution.height}`
        : `${Math.round((chosenVariant.bandwidth || 0) / 1000)} kbps`;
      log(`${label}Master playlist: ${picked.variants.length} variant(s); selected highest quality: ${quality}${chosenVariant.codecs ? " · " + chosenVariant.codecs : ""}.`);
      if (!multiPart) {
        report(progress, {
          status: "preparing",
          percent: 0,
          message: "Reading playlist…",
          detail: `Selected highest quality: ${quality}`,
        });
      }
      if (picked.hasSeparateAudio && picked.muxedCount === 0) {
        log(`${label}Warning: no muxed AAC variant was declared; the highest-bandwidth variant was selected and will be checked for audio.`);
      }
      return { master, picked, chosen: chosenVariant };
    }

    // Phase 1: read every part's playlist/file. Parts from Scaler's class session
    // API are separate recordings, each with its own (signed) URL. Scaler's player
    // treats non-.m3u8 URLs as direct video sources, so a part can be a direct MP4.
    const specs = [];
    for (let i = 0; i < playlistUrls.length; i++) {
      const partUrl = playlistUrls[i];
      const label = multiPart ? `Part ${i + 1}/${playlistUrls.length} · ` : "";
      if (multiPart) {
        report(progress, {
          status: "preparing",
          percent: 0,
          partIndex: i + 1,
          partCount: playlistUrls.length,
          message: `Reading playlist ${i + 1} / ${playlistUrls.length}…`,
          detail: `Checking recording part ${i + 1}`,
        });
      }
      const fetched = await fetchPlaylistOrFile(partUrl, label);
      if (fetched.kind === "mp4") {
        specs.push({ partUrl, label, kind: "mp4", mp4Bytes: fetched.bytes, response: fetched.response });
        continue;
      }
      const text = fetched.text;
      if (fetched.kind === "master" || HLSParser.isMaster(text)) {
        const info = pickFromMaster(partUrl, text, label);
        specs.push({ partUrl, label, kind: "master", master: info.master, picked: info.picked, chosen: info.chosen });
        continue;
      }
      if (fetched.kind !== "media" && !HLSParser.isMedia(text)) {
        throw partError(label, makePlaylistError(partUrl, label, fetched.response), signal);
      }
      // URL-name heuristics can misclassify a master playlist (for example a
      // variant named index.m3u8 and a master named video.m3u8). Before
      // settling for a single captured variant, check the other captured
      // playlists for a real master so the highest quality can be chosen.
      const alternates = !multiPart && Array.isArray(options.alternatePlaylistUrls)
        ? options.alternatePlaylistUrls
        : [];
      let masterHit = null;
      for (const altUrl of alternates) {
        if (!altUrl || altUrl === partUrl) continue;
        let altText;
        try {
          const altRes = await fetcher.requestWithMeta(altUrl, "text", signal, null, {
            accept: (res) => {
              const t = String(res.data || "");
              return HLSParser.isMaster(t) || HLSParser.isMedia(t);
            },
          });
          altText = String(altRes.data || "");
        } catch (err) {
          if (signal && signal.aborted) throw abortError();
          log(`Could not check captured playlist ${altUrl}: ${err && err.message ? err.message : err}`);
          continue;
        }
        if (HLSParser.isMaster(altText)) {
          masterHit = { url: altUrl, text: altText };
          break;
        }
      }
      if (masterHit) {
        log("The first captured playlist was a media playlist; using a captured master playlist so the highest quality can be selected.");
        const info = pickFromMaster(masterHit.url, masterHit.text, label);
        specs.push({ partUrl, label, kind: "master", master: info.master, picked: info.picked, chosen: info.chosen });
      } else {
        specs.push({ partUrl, label, kind: "media", master: null, picked: null, chosen: null, mediaText: text });
      }
    }

    // Phase 1b: when parts have different quality ladders, choose the highest
    // resolution available in every part so the encodings can be merged.
    if (multiPart && specs.every((s) => s.picked)) {
      const common = chooseCommonVariants(specs.map((s) => s.picked));
      if (common) {
        let different = false;
        for (let i = 0; i < specs.length; i++) {
          if (common[i] && common[i] !== specs[i].chosen) {
            specs[i].chosen = common[i];
            different = true;
          }
        }
        if (different) {
          log(`Selected ${qualityLabelFor(common[0])} for all ${specs.length} parts so they can be merged.`);
        }
      }
    }

    // HLS paths need WebCrypto for AES-128 and the assembler for TS/fMP4.
    const needsHls = specs.some((spec) => spec.kind !== "mp4");
    if (needsHls) {
      if (!MP4Assembler) throw new Error("MP4 assembler failed to load (lib/mp4-assembler.js)");
      if (!cryptoApi || !cryptoApi.subtle) throw new Error("WebCrypto is not available in this browser context.");
    }

    // Phase 2: load and validate the media playlist for every part.
    const partData = [];
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (spec.kind === "mp4") {
        const mp4Bytes = toUint8(spec.mp4Bytes);
        let inspection = null;
        let inspectionError = null;
        const remuxModuleForInspect = loadRemuxModule(options);
        if (remuxModuleForInspect && typeof remuxModuleForInspect.inspectMp4 === "function") {
          try {
            inspection = remuxModuleForInspect.inspectMp4(mp4Bytes);
          } catch (e) {
            inspectionError = e;
            inspection = null;
          }
        }
        partData.push({ spec, media: null, info: { encrypted: false, hasMap: false, directMp4: true, mp4Bytes, inspection, inspectionError } });
        if (multiPart) {
          const dur = inspection && inspection.movieDuration ? formatExactDuration(inspection.movieDuration) : "";
          log(`${spec.label.trim()} direct MP4${dur ? " · " + dur : ""}.`);
        } else {
          log("Source: direct MP4 file (no HLS playlist).");
          if (inspection && inspection.hasAudio === false) log("Warning: no audio track was detected in the MP4 header.");
        }
        continue;
      }
      let mediaText = spec.mediaText;
      let baseUrl = spec.partUrl;
      if (spec.kind === "master") {
        const mediaFetched = await fetchPlaylistText(spec.chosen.url, spec.label);
        mediaText = mediaFetched.text;
        baseUrl = spec.chosen.url;
      }
      const partMedia = HLSParser.parseMedia(mediaText, baseUrl);
      const info = validateMedia(partMedia);
      if (multiPart) {
        log(
          `${spec.label.trim()} ${partMedia.segments.length.toLocaleString()} segments` +
          `${spec.chosen ? ` at ${qualityLabelFor(spec.chosen)}` : ""} ? ` +
          `${info.encrypted ? "AES-128 encrypted" : "unencrypted"} ? ${info.hasMap ? "fMP4" : "MPEG-TS"}.`
        );
      } else {
        if (info.encrypted) log("Encryption: AES-128 (decrypting in browser).");
        else log("Encryption: none.");
        log(info.hasMap
          ? "Container: fragmented MP4 (init segment + media segments)."
          : "Container: MPEG-TS (will be transmuxed to MP4 with mux.js).");
      }
      partData.push({ spec, media: partMedia, info });
    }

    // Single direct-MP4 recording: save it as-is after a basic A/V check.
    if (!multiPart && partData.length === 1 && partData[0].info && partData[0].info.directMp4) {
      const direct = partData[0];
      const bytes = direct.info.mp4Bytes;
      const inspection = direct.info.inspection;
      const inspectionError = direct.info.inspectionError;
      if (inspection && inspection.fragmented) {
        throw new Error("This recording is a fragmented MP4 file that cannot be saved directly in this mode. Please share the URL pattern so support can be added.");
      }
      if (!inspection) {
        const detail = inspectionError && inspectionError.message ? ` (${inspectionError.message})` : "";
        throw new Error(
          "This recording URL returned a direct MP4 file, but its structure could not be verified safely" + detail +
          ". The file was not saved."
        );
      }
      if (inspection && inspection.hasVideo === false) {
        throw new Error("No video track was found in this MP4 recording, so it was not saved.");
      }
      if (inspection && inspection.hasAudio === false) {
        throw new Error("No audio track was found in this MP4 recording, so a silent file was not saved.");
      }
      const quality = (inspection && inspection.videoHeight) ? `${Math.round(inspection.videoHeight)}p` : "";
      const base = sanitizeFileBase(deriveTitle(options.title, options.pageUrl));
      const filename = `Scaler/${base}${quality ? " - " + quality : ""}.mp4`;
      report(progress, { status: "building", percent: 100, message: "Building MP4?", detail: "Preparing direct MP4 file" });
      await yieldToUi();
      if (signal && signal.aborted) throw abortError();
      const blob = new BlobCtor([bytes], { type: "video/mp4" });
      log(`MP4 ready: ${formatBytes(blob.size)} (direct MP4).`);
      report(progress, { status: "saving", percent: 100, message: "Saving MP4?", detail: filename });
      if (signal && signal.aborted) throw abortError();
      log(`Saving as ${filename}…`);
      let saved;
      try {
        saved = await saver(browserApi, blob, filename, log);
      } catch (err) {
        throw new Error(err && err.message ? err.message : String(err));
      }
      log(`Done. ${saved.filename || filename}`);
      return {
        saved,
        filename: saved.filename || filename,
        size: blob.size,
        verification: { summary: "direct MP4 file (not HLS) · video + audio checked from header" },
        duration: inspection && inspection.movieDuration ? inspection.movieDuration : 0,
        chosen: quality ? { resolution: { height: Math.round(inspection.videoHeight) } } : null,
        kind: "mp4",
        media: null,
        partCount: 1,
      };
    }

    // Multi-part direct MP4s: don't guess or merge incompatible files.
    // Save each direct MP4 part individually instead.
    if (multiPart && partData.some((pd) => pd.info && pd.info.directMp4)) {
      const allDirect = partData.every((pd) => pd.info && pd.info.directMp4);
      if (!allDirect) {
        const mp4Parts = partData.map((pd, idx) => (pd.info && pd.info.directMp4 ? idx + 1 : null)).filter(Boolean);
        throw new Error(
          `Parts ${mp4Parts.join(", ")} are direct MP4 files while other parts are HLS playlists. ` +
          `Mixed recording formats cannot be downloaded automatically.`
        );
      }
      const base = sanitizeFileBase(deriveTitle(options.title, options.pageUrl));
      const savedParts = [];
      let totalDuration = 0;
      let chosenHeight = 0;
      for (let i = 0; i < partData.length; i++) {
        const pd = partData[i];
        const bytes = toUint8(pd.info.mp4Bytes);
        const inspection = pd.info.inspection;
        if (inspection && inspection.fragmented) {
          throw partError(pd.spec.label, new Error("This recording part is a fragmented MP4 file and cannot be saved safely by this downloader."), signal);
        }
        if (!inspection) {
          const detail = pd.info.inspectionError && pd.info.inspectionError.message ? ` (${pd.info.inspectionError.message})` : "";
          throw partError(pd.spec.label, new Error("This recording part is a direct MP4 file, but its structure could not be verified safely" + detail + ". The file was not saved."), signal);
        }
        if (inspection.hasVideo === false) {
          throw partError(pd.spec.label, new Error("No video track was found in this MP4 recording part, so it was not saved."), signal);
        }
        if (inspection.hasAudio === false) {
          throw partError(pd.spec.label, new Error("No audio track was found in this MP4 recording part, so a silent file was not saved."), signal);
        }
        const quality = inspection.videoHeight ? `${Math.round(inspection.videoHeight)}p` : "";
        if (inspection.videoHeight) chosenHeight = Math.max(chosenHeight, Math.round(inspection.videoHeight));
        if (typeof inspection.movieDuration === "number") totalDuration += inspection.movieDuration;
        const filename = `Scaler/${base} - Part ${i + 1}${quality ? " - " + quality : ""}.mp4`;
        report(progress, {
          status: "saving",
          percent: Math.round((i / partData.length) * 100),
          partIndex: i + 1,
          partCount: partData.length,
          message: `Saving part ${i + 1} / ${partData.length}…`,
          detail: filename,
        });
        await yieldToUi();
        if (signal && signal.aborted) throw abortError();
        const blob = new BlobCtor([bytes], { type: "video/mp4" });
        log(`MP4 ready (part ${i + 1}/${partData.length}): ${formatBytes(blob.size)} (direct MP4).`);
        log(`Saving as ${filename}…`);
        let saved;
        try {
          saved = await saver(browserApi, blob, filename, log);
        } catch (err) {
          throw partError(pd.spec.label, err, signal);
        }
        savedParts.push({ saved, filename: saved.filename || filename, size: blob.size, duration: inspection.movieDuration || 0 });
      }
      log(`Done. Saved ${savedParts.length} MP4 part(s).`);
      const last = savedParts[savedParts.length - 1] || {};
      return {
        saved: last.saved || null,
        savedParts,
        filename: last.filename || "",
        size: savedParts.reduce((n, p) => n + (p.size || 0), 0),
        verification: { summary: "direct MP4 parts saved individually · video + audio checked from headers" },
        duration: totalDuration,
        chosen: chosenHeight ? { resolution: { height: chosenHeight } } : null,
        kind: "mp4-parts",
        media: null,
        partCount: partData.length,
      };
    }

    const segments = [];
    for (const pd of partData) {
      for (const seg of pd.media.segments) segments.push(seg);
    }
    const totalSegments = segments.length;
    const chosen = partData[0].spec.chosen;
    const kind = partData[0].spec.kind;
    const media = partData[0].media;

    if (multiPart) {
      log(`Downloading ${playlistUrls.length} parts · ${totalSegments} segments total${chosen ? ` at ${qualityLabelFor(chosen)}` : ""}…`);
    } else {
      log(`Downloading ${segments.length} segments${chosen ? ` at ${qualityLabelFor(chosen)}` : ""}…`);
    }

    const startedAt = Date.now();
    let downloadedBytes = 0;
    let processed = 0;

    report(progress, {
      status: "downloading",
      percent: 0,
      processed: 0,
      total: totalSegments,
      downloadedBytes: 0,
      partIndex: 1,
      partCount: partData.length,
      message: `Downloading 0 / ${totalSegments} segments`,
      detail: multiPart ? `Part 1/${partData.length} · 0 B downloaded` : "0 B downloaded",
    });

    function fetchMapBytes(mapInfo, mapSignal) {
      let headers = null;
      if (mapInfo.byterange && mapInfo.byterange.length) {
        const offset = mapInfo.byterange.offset || 0;
        headers = { Range: `bytes=${offset}-${offset + mapInfo.byterange.length - 1}` };
      }
      return fetcher.request(mapInfo.url, "bytes", mapSignal, headers);
    }

    async function fetchSegment(segment, segSignal) {
      let lastErr = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (segSignal.aborted) throw abortError();
        try {
          let headers = null;
          if (segment.byterange) {
            const start = segment.byterange.offset;
            const end = start + segment.byterange.length - 1;
            headers = { Range: `bytes=${start}-${end}` };
          }
          let data = await fetcher.request(segment.url, "bytes", segSignal, headers);
          if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
          if (!data.byteLength) throw new Error("empty segment");
          if (segment.key && segment.key.method === "AES-128") {
            data = await decryptAes128(data, segment, segSignal);
          }
          return data;
        } catch (err) {
          if (segSignal.aborted) throw abortError();
          lastErr = err;
          if (attempt < MAX_ATTEMPTS) {
            try {
              await sleep(600 * attempt, segSignal);
            } catch (e) {
              throw abortError();
            }
          }
        }
      }
      throw new Error(`segment ${segment.sequence + 1} failed after ${MAX_ATTEMPTS} attempts: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
    }

    let singleAssembler = null;
    const combinedFragments = [];
    const perPartFragments = [];
    const perPartDurations = [];
    let totalDuration = 0;

    for (let pi = 0; pi < partData.length; pi++) {
      const pd = partData[pi];
      const partSegments = pd.media.segments;
      const label = pd.spec.label;
      const assembler = MP4Assembler.create({ fetchMap: fetchMapBytes });
      const pending = new Map();
      let nextStart = 0;

      function startOne() {
        const index = nextStart++;
        const promise = fetchSegment(partSegments[index], signal).then(
          (data) => ({ ok: true, data }),
          (err) => ({ ok: false, err })
        );
        pending.set(index, promise);
      }

      while (nextStart < partSegments.length && pending.size < CONCURRENCY) startOne();

      try {
        for (let i = 0; i < partSegments.length; i++) {
          if (signal && signal.aborted) throw abortError();
          if (!pending.has(i)) {
            while (!pending.has(i) && nextStart < partSegments.length) startOne();
          }
          const promise = pending.get(i);
          if (!promise) throw new Error(`Internal scheduling error at segment ${i + 1}`);
          const fetched = await promise;
          pending.delete(i);
          if (!fetched.ok) throw fetched.err;
          if (signal && signal.aborted) throw abortError();

          await assembler.pushSegment(fetched.data, partSegments[i], signal);
          downloadedBytes += fetched.data.byteLength;
          processed++;
          const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
          const speed = downloadedBytes / elapsed;
          const eta = processed > 0 ? ((totalSegments - processed) * elapsed) / processed : Infinity;
          report(progress, {
            status: "downloading",
            percent: totalSegments ? Math.min(100, (processed / totalSegments) * 100) : 0,
            processed,
            total: totalSegments,
            downloadedBytes,
            speed,
            eta,
            partIndex: pi + 1,
            partCount: partData.length,
            message: `Downloading ${processed.toLocaleString()} / ${totalSegments.toLocaleString()} segments`,
            detail: `${multiPart ? `Part ${pi + 1}/${partData.length} · ` : ""}${formatBytes(downloadedBytes)} · ${formatBytes(speed)}/s · ETA ${formatDuration(eta)}`,
          });
          while (nextStart < partSegments.length && pending.size < CONCURRENCY) startOne();
        }
      } catch (err) {
        for (const promise of pending.values()) promise.catch(() => {});
        throw partError(label, err, signal);
      }

      if (multiPart) {
        const partResult = assembler.getResult();
        if (!partResult.hasAudio) {
          throw new Error(`${label}No audio track was found in this recording part, so a silent MP4 was not saved.`);
        }
        if (!partResult.hasVideo) {
          throw new Error(`${label}No video track was found in this recording part, so it was not merged.`);
        }
        const fragments = typeof assembler.getFragments === "function" ? assembler.getFragments() : partResult.parts;
        if (!fragments || !fragments.length) {
          throw new Error(`${label}The transmuxer produced no MP4 data. The stream may use an unsupported codec or container.`);
        }
        perPartFragments.push(fragments);
        perPartDurations.push(Number(partResult.totalDuration) || 0);
        for (const fragment of fragments) combinedFragments.push(fragment);
        totalDuration += Number(partResult.totalDuration) || 0;
      } else {
        singleAssembler = assembler;
      }
    }

    let result;
    if (multiPart) {
      report(progress, {
        status: "repacking",
        percent: 100,
        processed,
        total: totalSegments,
        downloadedBytes,
        partIndex: partData.length,
        partCount: partData.length,
        message: `Merging ${partData.length} parts into one MP4…`,
        detail: "Joining recording parts into one standard MP4",
      });
      await yieldToUi();
      if (signal && signal.aborted) throw abortError();
      if (!combinedFragments.length) {
        throw new Error("The transmuxer produced no MP4 data. The stream may use an unsupported codec or container.");
      }
      let remuxResult;
      let mergeError = null;
      try {
        remuxResult = remuxModule.remux(combinedFragments);
      } catch (err) {
        mergeError = err;
      }
      if (mergeError) {
        // Parts cannot be losslessly joined. Save each part as its own MP4
        // instead of failing or inventing a merge.
        log("Could not merge the parts into one MP4; saving each part individually instead: " +
          (mergeError && mergeError.message ? mergeError.message : String(mergeError)));
        const base = sanitizeFileBase(deriveTitle(options.title, options.pageUrl));
        const quality = qualityLabelFor(chosen);
        const savedParts = [];
        for (let pi = 0; pi < perPartFragments.length; pi++) {
          if (signal && signal.aborted) throw abortError();
          let partRemux;
          try {
            partRemux = remuxModule.remux(perPartFragments[pi]);
          } catch (err) {
            throw partError(partData[pi].spec.label, err, signal);
          }
          if (!partRemux.hasVideo || !partRemux.hasAudio) {
            throw new Error(partData[pi].spec.label + "No audio + video track was found in this recording part, so it was not saved.");
          }
          const partBlob = new BlobCtor(partRemux.parts, { type: "video/mp4" });
          const filename = `Scaler/${base} - Part ${pi + 1}${quality ? " - " + quality : ""}.mp4`;
          report(progress, {
            status: "saving",
            percent: Math.round((pi / perPartFragments.length) * 100),
            partIndex: pi + 1,
            partCount: perPartFragments.length,
            message: `Saving part ${pi + 1} / ${perPartFragments.length}…`,
            detail: filename,
          });
          if (signal && signal.aborted) throw abortError();
          log(`Saving as ${filename}…`);
          let saved;
          try {
            saved = await saver(browserApi, partBlob, filename, log);
          } catch (err) {
            throw partError(partData[pi].spec.label, err, signal);
          }
          savedParts.push({ saved, filename: saved.filename || filename, size: partBlob.size, duration: perPartDurations[pi] || 0 });
        }
        log(`Done. Saved ${savedParts.length} MP4 part(s).`);
        const last = savedParts[savedParts.length - 1] || {};
        return {
          saved: last.saved || null,
          savedParts,
          filename: last.filename || "",
          size: savedParts.reduce((n, item) => n + (item.size || 0), 0),
          verification: { summary: "recording parts saved individually · video + audio checked per part" },
          duration: totalDuration,
          chosen: chosen || null,
          kind: "parts",
          media,
          partCount: partData.length,
        };
      }
      log(`Merged ${partData.length} parts into one MP4 timeline.`);
      result = {
        parts: remuxResult.parts,
        mode: "multi",
        hasAudio: !!remuxResult.hasAudio,
        hasVideo: !!remuxResult.hasVideo,
        totalDuration,
        segmentCount: processed,
        remux: remuxResult,
        release() {
          if (remuxResult && Array.isArray(remuxResult.parts)) remuxResult.parts.length = 0;
        },
      };
    } else {
      report(progress, {
        status: "repacking",
        percent: 100,
        processed,
        total: totalSegments,
        downloadedBytes,
        partIndex: 1,
        partCount: 1,
        message: "Repacking MP4…",
        detail: "Converting media fragments into a standard MP4",
      });
      await yieldToUi();
      if (signal && signal.aborted) throw abortError();
      singleAssembler.finish();
      result = singleAssembler.getResult();
    }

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
    if (signal && signal.aborted) {
      try { result.release(); } catch (e) { /* ignore */ }
      throw abortError();
    }

    report(progress, {
      status: "verifying",
      percent: 100,
      message: "Verifying completeness…",
      detail: "Checking every segment, track and duration",
    });

    let verification;
    try {
      verification = verifyResult(result, segments, processed);
    } catch (err) {
      try { result.release(); } catch (e) { /* ignore */ }
      throw err;
    }
    log(`Verified: ${verification.summary}.`);
    log(
      `Streams: video ${formatExactDuration(verification.video.duration)} ` +
      `(${verification.video.syncSampleCount.toLocaleString()} keyframes), ` +
      `audio ${formatExactDuration(verification.audio.duration)} · standard MP4.`
    );

    report(progress, {
      status: "building",
      percent: 100,
      message: "Building MP4…",
      detail: "Assembling final file",
    });
    await yieldToUi();
    if (signal && signal.aborted) {
      try { result.release(); } catch (e) { /* ignore */ }
      throw abortError();
    }

    const blob = new BlobCtor(result.parts, { type: "video/mp4" });
    try { result.release(); } catch (e) { /* ignore */ }
    log(`MP4 built: ${formatBytes(blob.size)} (video + audio), standard non-fragmented MP4.`);

    const quality = qualityLabelFor(chosen);
    const base = sanitizeFileBase(deriveTitle(options.title, options.pageUrl));
    const filename = `Scaler/${base}${quality ? " - " + quality : ""}.mp4`;

    report(progress, {
      status: "saving",
      percent: 100,
      message: "Saving MP4…",
      detail: filename,
    });
    if (signal && signal.aborted) throw abortError();
    log(`Saving as ${filename}…`);

    let saved;
    try {
      saved = await saver(browserApi, blob, filename, log);
    } catch (err) {
      throw new Error(err && err.message ? err.message : String(err));
    }
    log(`Done. ${saved.filename || filename}`);
    return {
      saved,
      filename: saved.filename || filename,
      size: blob.size,
      verification,
      duration: Math.max(verification.video.duration, verification.audio.duration),
      chosen,
      kind,
      media,
      partCount: playlistUrls.length,
    };
  }

  return {
    download,
    chooseHighestVariant,
    chooseCommonVariants,
    verifyResult,
    validateMedia,
    inspectMediaStatic,
    formatBytes,
    formatDuration,
    formatExactDuration,
    deriveTitle,
    sanitizeFileBase,
    qualityLabelFor,
    withExpiryHint,
  };
});
