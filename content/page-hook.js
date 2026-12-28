"use strict";

/*
 * ScalerBuddy for Firefox - page-world helper (runs in the page's MAIN world).
 *
 * Scaler's class-session page ("This topic is divided into multiple sessions")
 * keeps every recording part in `batchLesson.recordingLinks` and only loads a
 * part's HLS playlist after the user presses Play on that part. To download
 * all parts as one video without making the user play each one, this hook
 * finds the full ordered part list in two ways:
 *
 *  1. API responses: wraps window.fetch / XMLHttpRequest and looks for JSON
 *     containing `recordingLinks` (also `recording_links`). The URL values in
 *     that object are the recording parts, in Scaler's own order.
 *  2. Rendered playlist DOM fallback: Scaler's player renders each part as a
 *     `.vp-playlist-item` React element whose props still carry `src` and
 *     `title`, even though `src` is stripped from the DOM attributes. Reading
 *     the React fiber props recovers the parts when the API response was
 *     cached (or loaded before this hook was injected).
 *
 * Found parts are handed to the isolated-world content script with
 * window.postMessage and also stored in a DOM attribute as a startup handoff.
 * No page behaviour is altered; responses are only cloned/read.
 */
(function () {
  if (window.__scalerMp4PageHookLoaded) return;
  window.__scalerMp4PageHookLoaded = true;

  var PARTS_ATTR = "data-scaler-mp4-parts";
  var MAX_PARTS = 12;
  var MAX_TEXT = 8000000;
  var lastSignature = "";
  var scanTimer = null;

  function isHttpUrl(value) {
    return typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value.trim());
  }

  function cleanParts(list) {
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length && out.length < MAX_PARTS; i++) {
      var raw = typeof list[i] === "string" ? list[i].trim() : "";
      if (!isHttpUrl(raw) || seen[raw]) continue;
      seen[raw] = true;
      out.push(raw);
    }
    return out;
  }

  function reportParts(rawList, source) {
    var parts = cleanParts(rawList || []);
    if (parts.length < 1) return;
    var signature = String(location.href) + "\n" + parts.join("\n");
    if (signature === lastSignature) return;
    lastSignature = signature;

    try {
      document.documentElement.setAttribute(
        PARTS_ATTR,
        JSON.stringify({ href: String(location.href), parts: parts })
      );
    } catch (e) { /* ignore */ }

    try {
      window.postMessage(
        {
          __scalerMp4: true,
          type: "RECORDING_PARTS",
          parts: parts,
          pageUrl: String(location.href),
          title: document.title || "",
          source: source || "",
        },
        "*"
      );
    } catch (e) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // 1. JSON response inspection (recordingLinks / recording_links)
  // -------------------------------------------------------------------------
  function urlFromValue(value, out, seen) {
    if (value == null) return;
    if (typeof value === "string") {
      var raw = value.trim();
      if (isHttpUrl(raw) && !seen[raw]) {
        seen[raw] = true;
        out.push(raw);
      }
      return;
    }
    if (typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) urlFromValue(value[i], out, seen);
      return;
    }
    var keys = ["url", "src", "link", "recordingLink", "recording_link", "m3u8", "hls", "source", "videoUrl", "video_url"];
    for (var k = 0; k < keys.length; k++) {
      if (value[keys[k]] != null) urlFromValue(value[keys[k]], out, seen);
    }
  }

  function linksToParts(links, out, seen) {
    if (links == null) return;
    if (typeof links === "string") {
      var raw = links.trim();
      if (/^[\[{]/.test(raw)) {
        try {
          linksToParts(JSON.parse(raw), out, seen);
          return;
        } catch (e) { /* fall through */ }
      }
      urlFromValue(raw, out, seen);
      return;
    }
    if (Array.isArray(links)) {
      for (var i = 0; i < links.length; i++) urlFromValue(links[i], out, seen);
      return;
    }
    if (typeof links === "object") {
      // Scaler stores recordingLinks as { "<id>": "<signed m3u8 url>", ... }.
      // Object.keys preserves Scaler's order (numeric keys ascending).
      var keys = Object.keys(links);
      for (var k = 0; k < keys.length; k++) urlFromValue(links[keys[k]], out, seen);
    }
  }

  function extractFromJson(data, out, seen, depth) {
    if (!data || typeof data !== "object" || depth > 8) return;
    if (Array.isArray(data)) {
      for (var i = 0; i < data.length; i++) extractFromJson(data[i], out, seen, depth + 1);
      return;
    }
    var keys = Object.keys(data);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      var value = data[key];
      if (!value) continue;
      var lower = key.toLowerCase();
      if (lower === "recordinglinks" || lower === "recording_links") {
        linksToParts(value, out, seen);
      } else if (typeof value === "object") {
        extractFromJson(value, out, seen, depth + 1);
      }
    }
  }

  function partsFromText(text) {
    if (typeof text !== "string" || text.length < 16 || text.length > MAX_TEXT) return [];
    if (!/recording_?links/i.test(text)) return [];
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return [];
    }
    var out = [];
    extractFromJson(data, out, {}, 0);
    return out;
  }

  var SKIP_PATH = /\.(?:m3u8|ts|m4s|mp4|m4a|aac|mp3|webm|js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|eot)$/i;

  function shouldInspect(url) {
    if (!url) return false;
    try {
      var u = new URL(String(url), location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      if (u.origin === location.origin && SKIP_PATH.test(u.pathname)) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function inspectText(text) {
    try {
      var parts = partsFromText(text);
      if (parts.length) reportParts(parts, "api");
    } catch (e) { /* never break the page */ }
  }

  // --- fetch ---------------------------------------------------------------
  try {
    var origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input, init) {
        var promise = origFetch.apply(this, arguments);
        try {
          var url = typeof input === "string" ? input : (input && input.url) || "";
          if (shouldInspect(url) && promise && typeof promise.then === "function") {
            promise.then(function (response) {
              try {
                if (!response || typeof response.clone !== "function") return;
                if (response.type === "opaque" || response.type === "opaqueredirect") return;
                var ct = "";
                try {
                  ct = (response.headers && response.headers.get && response.headers.get("content-type")) || "";
                } catch (e) { /* ignore */ }
                if (ct && !/json|text\/plain|javascript/i.test(ct)) return;
                var copy = response.clone();
                copy.text().then(inspectText, function () {});
              } catch (e) { /* ignore */ }
            }, function () {});
          }
        } catch (e) { /* ignore */ }
        return promise;
      };
    }
  } catch (e) { /* ignore */ }

  // --- XMLHttpRequest ------------------------------------------------------
  try {
    var XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      var origOpen = XHR.prototype.open;
      var origSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        try { this.__scalerMp4Url = String(url); } catch (e) { /* ignore */ }
        return origOpen.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        try {
          var xhr = this;
          if (shouldInspect(xhr.__scalerMp4Url)) {
            xhr.addEventListener("load", function () {
              try {
                var text = null;
                if (xhr.responseType === "" || xhr.responseType === "text") {
                  text = xhr.responseText;
                } else if (xhr.responseType === "json") {
                  text = xhr.response ? JSON.stringify(xhr.response) : "";
                }
                if (text) inspectText(text);
              } catch (e) { /* ignore */ }
            });
          }
        } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };
    }
  } catch (e) { /* ignore */ }

  // -------------------------------------------------------------------------
  // 2. Rendered playlist DOM fallback (React fiber props)
  // -------------------------------------------------------------------------
  function fiberOf(node) {
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (key.indexOf("__reactFiber$") === 0 || key.indexOf("__reactInternalInstance$") === 0) {
        return node[key];
      }
    }
    return null;
  }

  function playlistItemUrl(node) {
    var fiber = fiberOf(node);
    for (var depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
      var props = fiber.memoizedProps;
      if (!props || typeof props !== "object") continue;
      var src = "";
      if (typeof props.src === "string") src = props.src;
      else if (props.src && typeof props.src === "object") {
        src = props.src.url || props.src.src || props.src.link || "";
      }
      if (!isHttpUrl(src)) continue;
      var title = typeof props.title === "string" ? props.title : "";
      var looksLikePart =
        /\.m3u8(?:$|\?)/i.test(src) ||
        /^recording\s*\d+/i.test(title) ||
        ("isSelected" in props && "selectedClassName" in props);
      if (looksLikePart) return src.trim();
    }
    return "";
  }

  function scanPlaylistDom() {
    try {
      var nodes = document.querySelectorAll(".vp-playlist-item");
      if (!nodes || !nodes.length) return;
      var urls = [];
      for (var i = 0; i < nodes.length; i++) {
        var url = playlistItemUrl(nodes[i]);
        if (url) urls.push(url);
      }
      if (urls.length) reportParts(urls, "playlist");
    } catch (e) { /* ignore */ }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scanPlaylistDom();
    }, 250);
  }

  try {
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        if (mutations[i].addedNodes && mutations[i].addedNodes.length) {
          scheduleScan();
          return;
        }
      }
    });
    var startObserver = function () {
      try {
        if (document.documentElement) {
          observer.observe(document.documentElement, { childList: true, subtree: true });
        }
        scheduleScan();
      } catch (e) { /* ignore */ }
    };
    if (document.documentElement) startObserver();
    else document.addEventListener("DOMContentLoaded", startObserver, { once: true });
  } catch (e) { /* ignore */ }

  // The playlist items may re-render without childList changes; a light poll
  // keeps the fallback reliable without affecting page performance.
  setInterval(scanPlaylistDom, 2000);
  document.addEventListener("DOMContentLoaded", scanPlaylistDom, { once: true });
})();
