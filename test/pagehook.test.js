"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HOOK_SOURCE = fs.readFileSync(path.join(__dirname, "..", "content", "page-hook.js"), "utf8");

function fakeResponse(payload, contentType) {
  return {
    type: "basic",
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? (contentType || "application/json") : null) },
    clone() {
      return { text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)) };
    },
  };
}

function loadHook(options) {
  options = options || {};
  const posted = [];
  const attrs = {};
  const docListeners = {};
  const observers = [];
  const location = {
    href: options.href || "https://www.scaler.com/academy/mentee-dashboard/class/72637/session?joinSession=1",
  };
  const origFetch = options.fetch || (async () => fakeResponse({}));

  class FakeXHR {
    constructor() {
      this._listeners = {};
      this.responseType = "";
      this.response = null;
      this.responseText = "";
    }
    open(method, url) { this._method = method; this._url = url; }
    send() { this._sent = true; }
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
    getResponseHeader() { return "application/json"; }
    fire(type) { (this._listeners[type] || []).forEach((fn) => fn()); }
  }

  const documentElement = {
    setAttribute(key, value) { attrs[key] = String(value); },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null; },
  };
  const document = {
    documentElement,
    title: options.title || "Class 72637 | Scaler",
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    querySelectorAll(selector) {
      if (selector !== ".vp-playlist-item") return [];
      return options.items ? options.items() : [];
    },
  };
  const window = {
    fetch: origFetch,
    XMLHttpRequest: FakeXHR,
    postMessage(data) { posted.push(data); },
  };
  const sandbox = {
    window,
    document,
    location,
    URL,
    console,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    // The DOM fallback's timers are not needed for these tests; the
    // DOMContentLoaded listener runs the same scan synchronously.
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(HOOK_SOURCE, sandbox);

  return {
    window,
    document,
    location,
    posted,
    attrs,
    docListeners,
    fireDomReady() {
      (docListeners.DOMContentLoaded || []).forEach((fn) => fn());
    },
  };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function partMessages(posted) {
  return posted.filter((m) => m && m.type === "RECORDING_PARTS");
}

test("page hook extracts ordered recordingLinks from fetch JSON responses", async () => {
  const payload = {
    data: {
      batchLesson: {
        id: 72637,
        title: "DSA Lecture",
        recordingLinks: {
          "1": "https://cdn.scaler.com/rec/part1.m3u8?Expires=1",
          "2": "https://cdn.scaler.com/rec/part2.m3u8?Expires=2",
          "3": "https://cdn.scaler.com/rec/part3.m3u8?Expires=3",
          "4": "https://cdn.scaler.com/rec/part4.m3u8?Expires=4",
        },
      },
    },
  };
  const ctx = loadHook({ fetch: async () => fakeResponse(payload) });

  await ctx.window.fetch("https://www.scaler.com/api/classes/72637", { credentials: "include" });
  await flush();

  const messages = partMessages(ctx.posted);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].pageUrl, ctx.location.href);
  assert.equal(messages[0].title, "Class 72637 | Scaler");
  assert.equal(messages[0].__scalerMp4, true);
  assert.deepEqual(Array.from(messages[0].parts), Object.values(payload.data.batchLesson.recordingLinks));
  assert.equal(messages[0].parts.length, 4);

  const handoff = JSON.parse(ctx.attrs["data-scaler-mp4-parts"]);
  assert.equal(handoff.href, ctx.location.href);
  assert.deepEqual(handoff.parts, Array.from(messages[0].parts));

  // The same response again must not re-post the same parts.
  await ctx.window.fetch("https://www.scaler.com/api/classes/72637");
  await flush();
  assert.equal(partMessages(ctx.posted).length, 1);
});

test("page hook ignores unrelated, non-JSON and media responses", async () => {
  const ctx = loadHook({
    fetch: async (url) => {
      if (url.includes("other")) return fakeResponse({ data: { lessons: [{ id: 1, title: "x" }] } });
      if (url.includes("html")) return fakeResponse("<html>recordingLinks</html>", "text/html");
      if (url.includes("plain")) return fakeResponse("ok", "text/plain");
      return fakeResponse({}, "application/json");
    },
  });

  await ctx.window.fetch("https://www.scaler.com/api/other");
  await ctx.window.fetch("https://www.scaler.com/page.html");
  await ctx.window.fetch("https://cdn.scaler.com/rec/part1.m3u8");
  await ctx.window.fetch("https://cdn.scaler.com/rec/seg1.ts");
  await flush();

  assert.equal(partMessages(ctx.posted).length, 0);
  assert.equal(ctx.attrs["data-scaler-mp4-parts"], undefined);
});

test("page hook extracts recording parts from XHR JSON responses", async () => {
  const payload = {
    batchLesson: {
      recording_links: [
        { title: "Recording 1", url: "https://cdn.scaler.com/xhr/part1.m3u8" },
        { title: "Recording 2", url: "https://cdn.scaler.com/xhr/part2.m3u8" },
      ],
    },
  };
  const ctx = loadHook();
  const xhr = new ctx.window.XMLHttpRequest();
  xhr.open("GET", "https://www.scaler.com/api/classes/72637");
  xhr.responseType = "json";
  xhr.response = payload;
  xhr.send();
  xhr.fire("load");
  await flush();

  const messages = partMessages(ctx.posted);
  assert.equal(messages.length, 1);
  assert.deepEqual(Array.from(messages[0].parts), [
    "https://cdn.scaler.com/xhr/part1.m3u8",
    "https://cdn.scaler.com/xhr/part2.m3u8",
  ]);
});

function playlistItem(url, title) {
  // React attaches __reactFiber$<random> to host DOM nodes; the function
  // component fiber (PlaylistItem) sits on the `return` chain and still
  // carries the `src` prop that was stripped from the DOM element.
  const componentFiber = {
    memoizedProps: {
      className: "me-cr-playlist-item",
      selectedClassName: "me-cr-playlist-item--selected",
      isSelected: false,
      src: url,
      title: title,
    },
    return: { memoizedProps: { children: "wrapper" }, return: null },
  };
  const hostFiber = {
    memoizedProps: { className: "vp-playlist-item", title: title },
    return: componentFiber,
  };
  return { __reactFiber$fixture: hostFiber };
}

test("page hook falls back to rendered playlist items via React fiber props", async () => {
  const items = [
    playlistItem("https://cdn.scaler.com/dom/part1.m3u8?sig=a", "Recording 1"),
    playlistItem("https://cdn.scaler.com/dom/part2.m3u8?sig=b", "Recording 2"),
    playlistItem("https://cdn.scaler.com/dom/part3.m3u8?sig=c", "Recording 3"),
    playlistItem("https://cdn.scaler.com/dom/part4.m3u8?sig=d", "Recording 4"),
  ];
  const ctx = loadHook({ items: () => items });
  ctx.fireDomReady();
  await flush();

  const messages = partMessages(ctx.posted);
  assert.equal(messages.length, 1);
  assert.deepEqual(Array.from(messages[0].parts), [
    "https://cdn.scaler.com/dom/part1.m3u8?sig=a",
    "https://cdn.scaler.com/dom/part2.m3u8?sig=b",
    "https://cdn.scaler.com/dom/part3.m3u8?sig=c",
    "https://cdn.scaler.com/dom/part4.m3u8?sig=d",
  ]);

  // A SPA route change with the same playlist mounted again must re-report so
  // the background (which clears captures on URL changes) learns them again.
  ctx.location.href = "https://www.scaler.com/academy/mentee-dashboard/class/72638/session";
  ctx.fireDomReady();
  await flush();
  const after = partMessages(ctx.posted);
  assert.equal(after.length, 2);
  assert.equal(after[1].pageUrl, ctx.location.href);
  assert.deepEqual(Array.from(after[1].parts), Array.from(after[0].parts));

  // An unrelated component carrying `src` is not treated as a recording part.
  const unrelated = [{
    __reactFiber$fixture: {
      memoizedProps: { src: "https://cdn.scaler.com/logo.png", title: "Logo" },
      return: null,
    },
  }];
  const other = loadHook({ items: () => unrelated });
  other.fireDomReady();
  await flush();
  assert.equal(partMessages(other.posted).length, 0);
});
