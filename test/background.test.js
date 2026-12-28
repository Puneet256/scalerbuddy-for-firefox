"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BACKGROUND_SOURCE = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

function loadBackground(engineImpl) {
  const sessionStore = {};
  const localStore = {};
  const messageListeners = [];
  const tabMessages = [];
  const runtimeMessages = [];
  const badges = new Map();
  const engineCalls = [];

  const makeStorage = (bag) => ({
    async get(key) {
      if (typeof key === "string") return { [key]: bag[key] };
      return { ...bag };
    },
    async set(values) { Object.assign(bag, values); },
  });

  const browser = {
    storage: { session: makeStorage(sessionStore), local: makeStorage(localStore) },
    webRequest: { onBeforeRequest: { addListener() {} } },
    tabs: {
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      async get(id) { return { id, url: "https://www.scaler.com/academy/mentee-dashboard/class/72637/session?joinSession=1", title: "Class 72637 | Scaler" }; },
      async sendMessage(tabId, message) { tabMessages.push({ tabId, message }); return { ok: true }; },
      create() { throw new Error("tabs.create must never be called"); },
    },
    runtime: {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      async sendMessage(message) { runtimeMessages.push(message); },
      async getPlatformInfo() { return {}; },
    },
    action: {
      setBadgeText({ tabId, text }) { badges.set(tabId, text); return Promise.resolve(); },
      setBadgeBackgroundColor() { return Promise.resolve(); },
    },
    downloads: {},
  };

  const ScalerEngine = {
    formatBytes: (n) => `${n} B`,
    withExpiryHint: (m) => m,
    async download(options) {
      engineCalls.push(options);
      if (engineImpl) return engineImpl(options);
      if (options.onProgress) {
        options.onProgress({ status: "downloading", percent: 50, processed: 2, total: 4, downloadedBytes: 1000, partIndex: 2, partCount: options.parts ? options.parts.length : 1 });
      }
      return {
        saved: { filename: options.parts ? "C:\\Downloads\\Scaler\\Class 72637 - 720p.mp4" : "C:\\Downloads\\Scaler\\single.mp4" },
        filename: options.parts ? "C:\\Downloads\\Scaler\\Class 72637 - 720p.mp4" : "C:\\Downloads\\Scaler\\single.mp4",
        size: 1234,
        duration: 20,
        partCount: options.parts ? options.parts.length : 1,
        verification: { summary: "4/4 segments · 20.0s · video + audio OK" },
      };
    },
  };

  const sandbox = {
    browser,
    ScalerEngine,
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_SOURCE, sandbox);

  function send(message, sender) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sendResponse = (response) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      try {
        for (const listener of messageListeners) {
          const keepOpen = listener(message, sender || {}, sendResponse);
          if (!keepOpen) {
            // Synchronous listeners do not call sendResponse; nothing to wait for.
            if (!settled) resolve(undefined);
            return;
          }
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  return { send, engineCalls, tabMessages, runtimeMessages, badges, sessionStore };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

test("background stores RECORDING_PARTS and starts one merged background download for all parts", async () => {
  const bg = loadBackground();
  const tab = { id: 42, title: "Class 72637 | Scaler", url: "https://www.scaler.com/academy/mentee-dashboard/class/72637/session?joinSession=1" };
  const parts = [
    "https://cdn.scaler.com/rec/part1.m3u8?Expires=1",
    "https://cdn.scaler.com/rec/part2.m3u8?Expires=2",
    "https://cdn.scaler.com/rec/part3.m3u8?Expires=3",
    "https://cdn.scaler.com/rec/part4.m3u8?Expires=4",
  ];

  const res = await bg.send({ type: "RECORDING_PARTS", parts, pageUrl: tab.url, title: tab.title }, { tab });
  assert.equal(res.ok, true);

  // The page is told to show its floating Download MP4 pill.
  assert.ok(bg.tabMessages.some((m) => m.tabId === 42 && m.message.type === "SCALER_STREAM_CAPTURED"));
  assert.equal(bg.badges.get(42), "MP4");

  const streams = await bg.send({ type: "GET_STREAMS", tabId: 42 }, {});
  assert.equal(streams.ok, true);
  assert.deepEqual(Array.from(streams.entry.parts, (p) => p.url), parts);

  // Download starts without any captured .m3u8 candidate and without a new tab.
  const started = await bg.send({ type: "START_DOWNLOAD", tabId: 42, title: tab.title, pageUrl: tab.url }, {});
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  await waitFor(() => bg.engineCalls.length === 1);
  assert.deepEqual(Array.from(bg.engineCalls[0].parts), parts);
  assert.equal(bg.engineCalls[0].playlistUrl, parts[0]);
  assert.deepEqual(Array.from(bg.engineCalls[0].alternatePlaylistUrls), []);
  assert.equal(bg.engineCalls[0].tabId, 42);

  await waitFor(() => bg.badges.get(42) === "OK");
  const state = await bg.send({ type: "GET_DOWNLOAD_STATE", tabId: 42 }, {});
  assert.equal(state.state.status, "done");
  assert.equal(state.state.partCount, 4);
  assert.match(state.state.detail, /4 parts merged/);
  assert.match(state.state.filename, /Class 72637 - 720p\.mp4$/);
});

test("background falls back to captured stream candidates when no parts were reported", async () => {
  const bg = loadBackground();
  const tab = { id: 7, title: "Meeting | Scaler", url: "https://www.scaler.com/meetings/i/demo/archive" };
  const sent = await bg.send({
    type: "M3U8_CAPTURED",
    url: "https://cdn.scaler.com/meetings/demo/master.m3u8?token=abc",
    pageUrl: tab.url,
    title: tab.title,
  }, { tab });
  assert.equal(sent, undefined);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const started = await bg.send({ type: "START_DOWNLOAD", tabId: 7, title: tab.title, pageUrl: tab.url }, {});
  assert.equal(started.ok, true);
  await waitFor(() => bg.engineCalls.length === 1);
  assert.equal(bg.engineCalls[0].parts, null);
  assert.match(bg.engineCalls[0].playlistUrl, /master\.m3u8/);
  await waitFor(() => bg.badges.get(7) === "OK");
  const state = await bg.send({ type: "GET_DOWNLOAD_STATE", tabId: 7 }, {});
  assert.equal(state.state.status, "done");
  assert.equal(state.state.partCount, 1);
  assert.doesNotMatch(state.state.detail, /parts merged/);
});
