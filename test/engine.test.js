"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Engine = require("../lib/download-engine.js");
const HLSParser = require("../lib/hls-parser.js");

function variant(bandwidth, height, extra) {
  return {
    url: `https://media.test/${height}p.m3u8`,
    bandwidth,
    averageBandwidth: null,
    resolution: { width: height * 16 / 9, height },
    frameRate: null,
    codecs: "avc1.4d401f,mp4a.40.2",
    audioGroup: null,
    videoGroup: null,
    name: null,
    order: 0,
    ...(extra || {}),
  };
}

test("chooseHighestVariant picks highest bandwidth regardless of playlist order", () => {
  const picked = Engine.chooseHighestVariant({
    variants: [variant(800000, 360), variant(4500000, 1080), variant(2200000, 720)],
    audioRenditions: [],
  });
  assert.equal(picked.variant.bandwidth, 4500000);
  assert.equal(picked.variant.resolution.height, 1080);
  assert.deepEqual(picked.variants.map((v) => v.bandwidth), [4500000, 2200000, 800000]);
});

test("chooseHighestVariant prefers a muxed variant over a higher video-only variant", () => {
  const picked = Engine.chooseHighestVariant({
    variants: [
      variant(6000000, 1080, { codecs: "avc1.640028", audioGroup: "audio" }),
      variant(2500000, 720, { codecs: "avc1.4d401f,mp4a.40.2", audioGroup: "audio" }),
    ],
    audioRenditions: [{ uri: "https://media.test/audio.m3u8" }],
  });
  assert.equal(picked.hasSeparateAudio, true);
  assert.equal(picked.variant.bandwidth, 2500000);
  assert.equal(picked.muxed, true);
  assert.equal(picked.muxedCount, 1);
});

test("chooseHighestVariant falls back to the highest variant when none is muxed", () => {
  const picked = Engine.chooseHighestVariant({
    variants: [
      variant(900000, 480, { codecs: "avc1.4d401e", audioGroup: "audio" }),
      variant(1800000, 720, { codecs: "avc1.4d401f", audioGroup: "audio" }),
    ],
    audioRenditions: [{ uri: "https://media.test/audio.m3u8" }],
  });
  assert.equal(picked.variant.bandwidth, 1800000);
  assert.equal(picked.muxedCount, 0);
  assert.equal(picked.muxed, false);
});

test("chooseCommonVariants picks the highest resolution available in every part", () => {
  const partA = Engine.chooseHighestVariant({
    variants: [variant(1200000, 360), variant(5000000, 1080), variant(2600000, 720)],
    audioRenditions: [],
  });
  const partB = Engine.chooseHighestVariant({
    variants: [variant(1100000, 360), variant(2500000, 720)],
    audioRenditions: [],
  });
  const common = Engine.chooseCommonVariants([partA, partB]);
  assert.deepEqual(common.map((v) => v.resolution.height), [720, 720]);
  assert.equal(common[0].bandwidth, 2600000);

  // Only muxed variants are eligible when a part declares a separate audio rendition.
  const withSeparateAudio = Engine.chooseHighestVariant({
    variants: [
      variant(9000000, 1080, { codecs: "avc1.640028", audioGroup: "audio" }),
      variant(2200000, 720, { codecs: "avc1.4d401f,mp4a.40.2", audioGroup: "audio" }),
    ],
    audioRenditions: [{ uri: "https://media.test/audio.m3u8" }],
  });
  const separateCommon = Engine.chooseCommonVariants([withSeparateAudio, partB]);
  assert.deepEqual(separateCommon.map((v) => v.resolution.height), [720, 720]);

  // No shared resolution: null so the engine keeps each part's own top quality
  // and lets the remuxer report a clear incompatibility error if needed.
  const noCommon = Engine.chooseCommonVariants([partA, Engine.chooseHighestVariant({
    variants: [variant(800000, 480)],
    audioRenditions: [],
  })]);
  assert.equal(noCommon, null);
});

function multiPartAssemblerFactory(perPart) {
  let created = 0;
  return {
    create() {
      const partIndex = created++;
      const info = perPart[partIndex];
      const pushed = [];
      return {
        async pushSegment(bytes, segment) {
          pushed.push({ marker: Array.from(bytes), url: segment.url });
        },
        getFragments() {
          return info.fragments;
        },
        finish() { throw new Error("multi-part engine must not call assembler.finish()"); },
        getResult() {
          return {
            parts: [],
            hasAudio: info.hasAudio !== false,
            hasVideo: info.hasVideo !== false,
            segmentCount: pushed.length,
            totalDuration: info.totalDuration,
            remux: null,
            release() {},
          };
        },
      };
    },
  };
}

test("download merges multiple recording parts into one MP4 and picks a common quality", async () => {
  const masterA = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
a1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720
a720.m3u8
`;
  const masterB = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720
b720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=852x480
b480.m3u8
`;
  const media = (name) => `#EXTM3U
#EXTINF:10.0,
${name}.ts
#EXT-X-ENDLIST
`;
  const requested = [];
  const fakeFetch = async (url) => {
    requested.push(url);
    if (url === "https://media.test/part1.m3u8") return { ok: true, status: 200, text: async () => masterA };
    if (url === "https://media.test/part2.m3u8") return { ok: true, status: 200, text: async () => masterB };
    if (url === "https://media.test/a720.m3u8") return { ok: true, status: 200, text: async () => media("a720seg") };
    if (url === "https://media.test/b720.m3u8") return { ok: true, status: 200, text: async () => media("b720seg") };
    if (url === "https://media.test/a720seg.ts") {
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0xa1]).buffer };
    }
    if (url === "https://media.test/b720seg.ts") {
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0xb2]).buffer };
    }
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };

  const fragments = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6, 7, 8, 9])];
  const fakeAssembler = multiPartAssemblerFactory([
    { fragments: fragments.slice(0, 2), totalDuration: 10 },
    { fragments: fragments.slice(2), totalDuration: 10 },
  ]);

  let remuxed = null;
  let saved = null;
  const phases = [];
  const logs = [];
  const result = await Engine.download({
    parts: ["https://media.test/part1.m3u8", "https://media.test/part2.m3u8"],
    title: "Class 72637 Session | Scaler",
    pageUrl: "https://www.scaler.com/academy/mentee-dashboard/class/72637/session?joinSession=1",
    fetch: fakeFetch,
    hlsParser: HLSParser,
    assemblerModule: fakeAssembler,
    crypto: { subtle: {} },
    remuxModule: {
      remux(list) {
        remuxed = list;
        return {
          parts: [new Uint8Array([9, 8, 7])],
          hasAudio: true,
          hasVideo: true,
          sectionCount: 2,
          chunkCount: 4,
          trafCount: 4,
          emptyFragments: 0,
          tfdtBackwards: 0,
          tracks: [
            { handler: "vide", sampleCount: 20, chunkCount: 2, fragmentCount: 2, duration: 20, syncSampleCount: 2 },
            { handler: "soun", sampleCount: 30, chunkCount: 2, fragmentCount: 2, duration: 20 },
          ],
        };
      },
    },
    onProgress: (p) => phases.push(p),
    onLog: (line) => logs.push(line),
    saveBlob: async (browserApi, blob, filename) => {
      saved = { blob, filename };
      return { downloadId: 55, filename: filename };
    },
  });

  // Both parts use the highest shared resolution (720p), never the 1080p or
  // 480p variant that only one part offers.
  assert.ok(requested.includes("https://media.test/a720.m3u8"));
  assert.ok(requested.includes("https://media.test/b720.m3u8"));
  assert.ok(requested.includes("https://media.test/a720seg.ts"));
  assert.ok(requested.includes("https://media.test/b720seg.ts"));
  assert.ok(!requested.includes("https://media.test/a1080.m3u8"));
  assert.ok(!requested.includes("https://media.test/b480.m3u8"));
  assert.ok(!requested.includes("https://media.test/a1080.ts"));

  assert.deepEqual(remuxed, fragments, "all parts' fragments are passed to the remuxer in order");
  assert.equal(result.partCount, 2);
  assert.equal(result.chosen.resolution.height, 720);
  assert.equal(result.filename, "Scaler/Class 72637 Session - 720p.mp4");
  assert.equal(saved.filename, "Scaler/Class 72637 Session - 720p.mp4");
  assert.equal(saved.blob.size, 3);
  assert.equal(result.duration, 20);
  assert.ok(logs.some((line) => /Selected 720p for all 2 parts so they can be merged/.test(line)));
  const downloading = phases.filter((p) => p.status === "downloading");
  assert.ok(downloading.some((p) => p.partIndex === 1 && p.partCount === 2));
  assert.ok(downloading.some((p) => p.partIndex === 2 && p.partCount === 2));
  assert.ok(phases.some((p) => p.status === "repacking" && /Merging 2 parts/.test(p.message)));
});

test("download labels part errors and refuses a part with no audio", async () => {
  const media = (name) => `#EXTM3U
#EXTINF:10.0,
${name}.ts
#EXT-X-ENDLIST
`;
  const fakeFetch = async (url) => {
    if (url === "https://media.test/part1.m3u8") return { ok: true, status: 200, text: async () => media("a") };
    if (url === "https://media.test/part2.m3u8") return { ok: true, status: 200, text: async () => media("b") };
    if (url === "https://media.test/a.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer };
    if (url === "https://media.test/b.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([2]).buffer };
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const fakeAssembler = multiPartAssemblerFactory([
    { fragments: [new Uint8Array([1])], totalDuration: 10 },
    { fragments: [new Uint8Array([2])], totalDuration: 10, hasAudio: false },
  ]);
  let saved = 0;
  await assert.rejects(
    () => Engine.download({
      parts: ["https://media.test/part1.m3u8", "https://media.test/part2.m3u8"],
      fetch: fakeFetch,
      hlsParser: HLSParser,
      assemblerModule: fakeAssembler,
      crypto: { subtle: {} },
      remuxModule: { remux: () => { throw new Error("must not remux a silent part"); } },
      saveBlob: async () => { saved++; return { filename: "x" }; },
    }),
    /Part 2\/2 · No audio track was found in this recording part/
  );
  assert.equal(saved, 0);
});

test("download saves HLS parts individually when they cannot be merged losslessly", async () => {
  const media = (name) => `#EXTM3U
#EXTINF:10.0,
${name}.ts
#EXT-X-ENDLIST
`;
  const fakeFetch = async (url) => {
    if (url === "https://media.test/part1.m3u8") return { ok: true, status: 200, text: async () => media("a") };
    if (url === "https://media.test/part2.m3u8") return { ok: true, status: 200, text: async () => media("b") };
    if (url === "https://media.test/a.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer };
    if (url === "https://media.test/b.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([2]).buffer };
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const fakeAssembler = multiPartAssemblerFactory([
    { fragments: [new Uint8Array([1])], totalDuration: 10 },
    { fragments: [new Uint8Array([2])], totalDuration: 10 },
  ]);
  const saved = [];
  const result = await Engine.download({
    parts: ["https://media.test/part1.m3u8", "https://media.test/part2.m3u8"],
    title: "Class 72637 Session",
    fetch: fakeFetch,
    hlsParser: HLSParser,
    assemblerModule: fakeAssembler,
    crypto: { subtle: {} },
    remuxModule: {
      remux(inputs) {
        if (inputs.length > 1) throw new Error("The recording parts use different video encodings and cannot be merged losslessly");
        return {
          parts: [new Uint8Array([inputs.length === 1 ? 7 : 8])],
          hasAudio: true,
          hasVideo: true,
        };
      },
    },
    saveBlob: async (_api, blob, filename) => { saved.push({ blob, filename }); return { filename }; },
  });

  assert.equal(result.kind, "parts");
  assert.equal(result.partCount, 2);
  assert.equal(saved.length, 2);
  assert.match(saved[0].filename, /Scaler\/Class 72637 Session - Part 1/);
  assert.match(saved[1].filename, /Scaler\/Class 72637 Session - Part 2/);
});

test("download saves nothing if an individual part cannot be remuxed", async () => {
  const media = (name) => `#EXTM3U
#EXTINF:10.0,
${name}.ts
#EXT-X-ENDLIST
`;
  const fakeFetch = async (url) => {
    if (url === "https://media.test/part1.m3u8") return { ok: true, status: 200, text: async () => media("a") };
    if (url === "https://media.test/part2.m3u8") return { ok: true, status: 200, text: async () => media("b") };
    if (url === "https://media.test/a.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer };
    if (url === "https://media.test/b.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([2]).buffer };
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const fakeAssembler = multiPartAssemblerFactory([
    { fragments: [new Uint8Array([1])], totalDuration: 10 },
    { fragments: [new Uint8Array([2])], totalDuration: 10 },
  ]);
  let saved = 0;
  await assert.rejects(
    () => Engine.download({
      parts: ["https://media.test/part1.m3u8", "https://media.test/part2.m3u8"],
      fetch: fakeFetch,
      hlsParser: HLSParser,
      assemblerModule: fakeAssembler,
      crypto: { subtle: {} },
      remuxModule: {
        remux: () => { throw new Error("Unsupported codec configuration"); },
      },
      saveBlob: async () => { saved++; return { filename: "x" }; },
    }),
    /Part 1\/2.*Unsupported codec configuration/
  );
  assert.equal(saved, 0);
});

function remuxFixture(overrides) {
  const video = {
    handler: "vide",
    sampleCount: 100,
    chunkCount: 10,
    fragmentCount: 10,
    duration: 20,
    syncSampleCount: 2,
  };
  const audio = {
    handler: "soun",
    sampleCount: 900,
    chunkCount: 10,
    fragmentCount: 10,
    duration: 19.98,
  };
  return {
    tracks: [video, audio],
    chunkCount: 20,
    trafCount: 20,
    emptyFragments: 0,
    tfdtBackwards: 0,
    ...(overrides || {}),
  };
}

test("verifyResult accepts a complete audio+video result", () => {
  const result = {
    segmentCount: 2,
    totalDuration: 20,
    remux: remuxFixture(),
  };
  const check = Engine.verifyResult(result, [{}, {}], 2);
  assert.equal(check.summary, "2/2 segments · 20.0s · video + audio OK");
});

test("verifyResult rejects missing audio and incomplete or inconsistent output", () => {
  const segs = [{}, {}];
  const base = { segmentCount: 2, totalDuration: 20 };

  assert.throws(
    () => Engine.verifyResult({ ...base, remux: remuxFixture({ tracks: [remuxFixture().tracks[0]] }) }, segs, 2),
    /no audio track/
  );
  assert.throws(
    () => Engine.verifyResult({ ...base, remux: remuxFixture({ emptyFragments: 1 }) }, segs, 2),
    /contained no samples/
  );
  assert.throws(
    () => Engine.verifyResult({ ...base, remux: remuxFixture({ tfdtBackwards: 1 }) }, segs, 2),
    /went backwards in time/
  );
  assert.throws(
    () => Engine.verifyResult(baseNoRemux(), segs, 1),
    /Completeness check failed: only 1 of 2 segments/
  );
  const shortAudio = { ...remuxFixture().tracks[1], duration: 10 };
  assert.throws(
    () => Engine.verifyResult({ ...base, remux: remuxFixture({ tracks: [remuxFixture().tracks[0], shortAudio] }) }, segs, 2),
    /durations differ|shorter than the playlist duration/
  );
});

function baseNoRemux() {
  return { segmentCount: 2, totalDuration: 20, remux: remuxFixture() };
}

test("download selects the highest quality variant and saves through saveBlob", async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360
360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
`;
  const media = `#EXTM3U
#EXTINF:10.0,
seg0.ts
#EXTINF:10.0,
seg1.ts
#EXT-X-ENDLIST
`;
  const requested = [];
  const fakeFetch = async (url, init) => {
    requested.push({ url, init });
    if (url === "https://media.test/master.m3u8") {
      return { ok: true, status: 200, text: async () => master };
    }
    if (url === "https://media.test/1080p.m3u8") {
      return { ok: true, status: 200, text: async () => media };
    }
    if (url === "https://media.test/seg0.ts" || url === "https://media.test/seg1.ts") {
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0, 1, 2, 3]).buffer };
    }
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };

  const pushed = [];
  let finishCalled = 0;
  const fakeAssembler = {
    create() {
      return {
        async pushSegment(bytes, segment) {
          pushed.push({ bytes, url: segment.url });
        },
        finish() { finishCalled++; },
        getResult() {
          return {
            parts: [new Uint8Array([1, 2, 3, 4])],
            hasAudio: true,
            hasVideo: true,
            segmentCount: pushed.length,
            totalDuration: 20,
            remux: remuxFixture(),
            release() {},
          };
        },
      };
    },
  };

  let saved = null;
  const phases = [];
  const logs = [];
  const result = await Engine.download({
    playlistUrl: "https://media.test/master.m3u8",
    tabId: 7,
    title: "My Lecture | Scaler",
    pageUrl: "https://www.scaler.com/meetings/i/lecture/archive",
    fetch: fakeFetch,
    hlsParser: HLSParser,
    assemblerModule: fakeAssembler,
    crypto: { subtle: {} },
    onProgress: (p) => phases.push(p.status),
    onLog: (line) => logs.push(line),
    saveBlob: async (browserApi, blob, filename) => {
      saved = { blob, filename };
      return { downloadId: 99, filename: "C:\\Downloads\\" + filename.replace(/\//g, "\\") };
    },
  });

  assert.equal(pushed.length, 2);
  assert.deepEqual(pushed.map((p) => p.url), ["https://media.test/seg0.ts", "https://media.test/seg1.ts"]);
  assert.ok(requested.some((r) => r.url === "https://media.test/1080p.m3u8"));
  assert.ok(!requested.some((r) => r.url.includes("720p") || r.url.includes("360p")));
  assert.equal(finishCalled, 1);
  assert.equal(saved.blob.type, "video/mp4");
  assert.equal(saved.blob.size, 4);
  assert.equal(saved.filename, "Scaler/My Lecture - 1080p.mp4");
  assert.equal(result.chosen.resolution.height, 1080);
  assert.equal(result.filename, "C:\\Downloads\\Scaler\\My Lecture - 1080p.mp4");
  assert.equal(result.kind, "master");
  assert.ok(phases.includes("downloading"));
  assert.ok(phases.includes("repacking"));
  assert.ok(phases.includes("verifying"));
  assert.ok(phases.includes("building"));
  assert.ok(phases.includes("saving"));
  assert.ok(logs.some((line) => /selected highest quality: 1920×1080/.test(line)));
});

test("download checks alternate captured playlists for a master when the first URL is a media playlist", async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
1080p.m3u8
`;
  const mediaFor = (segment) => `#EXTM3U
#EXTINF:10.0,
${segment}
#EXT-X-ENDLIST
`;
  const requested = [];
  const fakeFetch = async (url) => {
    requested.push(url);
    if (url === "https://media.test/720p.m3u8") return { ok: true, status: 200, text: async () => mediaFor("seg720.ts") };
    if (url === "https://media.test/video.m3u8") return { ok: true, status: 200, text: async () => master };
    if (url === "https://media.test/1080p.m3u8") return { ok: true, status: 200, text: async () => mediaFor("seg1080.ts") };
    if (url === "https://media.test/seg1080.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 9]).buffer };
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };

  const fakeAssembler = {
    create() {
      return {
        async pushSegment() {},
        finish() {},
        getResult() {
          return {
            parts: [new Uint8Array([1])],
            hasAudio: true,
            hasVideo: true,
            segmentCount: 1,
            totalDuration: 10,
            remux: remuxFixture({ tracks: [{ ...remuxFixture().tracks[0], duration: 10 }, { ...remuxFixture().tracks[1], duration: 10 }] }),
            release() {},
          };
        },
      };
    },
  };

  let savedFilename = null;
  const result = await Engine.download({
    playlistUrl: "https://media.test/720p.m3u8",
    alternatePlaylistUrls: ["https://media.test/video.m3u8"],
    fetch: fakeFetch,
    hlsParser: HLSParser,
    assemblerModule: fakeAssembler,
    crypto: { subtle: {} },
    saveBlob: async (browserApi, blob, filename) => {
      savedFilename = filename;
      return { downloadId: 2, filename };
    },
  });

  assert.ok(requested.includes("https://media.test/video.m3u8"));
  assert.ok(requested.includes("https://media.test/1080p.m3u8"));
  assert.ok(requested.includes("https://media.test/seg1080.ts"));
  assert.ok(!requested.includes("https://media.test/seg720.ts"), "did not download the lower variant's segment");
  assert.equal(result.chosen.resolution.height, 1080);
  assert.equal(savedFilename, "Scaler/Scaler recording - 1080p.mp4");
});

test("download falls back to the initial media playlist if no alternate is a master", async () => {
  const media = `#EXTM3U
#EXTINF:10.0,
seg0.ts
#EXT-X-ENDLIST
`;
  const fetched = [];
  const fakeFetch = async (url) => {
    fetched.push(url);
    if (url === "https://media.test/stream_1.m3u8") return { ok: true, status: 200, text: async () => media };
    if (url === "https://media.test/broken-master.m3u8") return { ok: false, status: 403, text: async () => "" };
    if (url === "https://media.test/seg0.ts") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2]).buffer };
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const fakeAssembler = {
    create() {
      return {
        async pushSegment() {},
        finish() {},
        getResult() {
          return {
            parts: [new Uint8Array([1])],
            hasAudio: true,
            hasVideo: true,
            segmentCount: 1,
            totalDuration: 10,
            remux: remuxFixture({ tracks: [{ ...remuxFixture().tracks[0], duration: 10 }, { ...remuxFixture().tracks[1], duration: 10 }] }),
            release() {},
          };
        },
      };
    },
  };
  const logs = [];
  const result = await Engine.download({
    playlistUrl: "https://media.test/stream_1.m3u8",
    alternatePlaylistUrls: ["https://media.test/broken-master.m3u8"],
    fetch: fakeFetch,
    hlsParser: HLSParser,
    assemblerModule: fakeAssembler,
    crypto: { subtle: {} },
    onLog: (line) => logs.push(line),
    saveBlob: async (browserApi, blob, filename) => ({ downloadId: 3, filename }),
  });
  assert.equal(result.kind, "media");
  assert.equal(result.chosen, null);
  assert.equal(fetched.includes("https://media.test/seg0.ts"), true);
  assert.ok(logs.some((line) => /Could not check captured playlist/.test(line)));
  assert.equal(result.filename, "Scaler/Scaler recording.mp4");
});


test("download saves a single direct MP4 recording without HLS parsing", async () => {
  const mp4Bytes = new Uint8Array([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0,105,115,111,109,97,118,99,49]);
  const requested = [];
  const fakeFetch = async (url) => {
    requested.push(url);
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => name.toLowerCase() === "content-type" ? "video/mp4" : null },
      url,
      arrayBuffer: async () => mp4Bytes.buffer.slice(mp4Bytes.byteOffset, mp4Bytes.byteOffset + mp4Bytes.byteLength),
      text: async () => "",
    };
  };
  let saved = null;
  const result = await Engine.download({
    playlistUrl: "https://media.test/recording.mp4?token=secret",
    title: "Class 72637 Session",
    pageUrl: "https://www.scaler.com/academy/mentee-dashboard/class/72637/session?joinSession=1",
    fetch: fakeFetch,
    hlsParser: HLSParser,
    remuxModule: {
      inspectMp4() {
        return { fragmented: false, hasAudio: true, hasVideo: true, movieDuration: 12.5, videoHeight: 720 };
      },
    },
    saveBlob: async (_api, blob, filename) => {
      saved = { blob, filename };
      return { downloadId: 9, filename };
    },
  });

  assert.deepEqual(requested, ["https://media.test/recording.mp4?token=secret"]);
  assert.equal(result.kind, "mp4");
  assert.equal(result.partCount, 1);
  assert.equal(result.filename, "Scaler/Class 72637 Session - 720p.mp4");
  assert.equal(saved.filename, "Scaler/Class 72637 Session - 720p.mp4");
  assert.equal(saved.blob.size, mp4Bytes.length);
  assert.equal(result.duration, 12.5);
});

test("download reports a clear diagnostic when a recording URL returns HTML instead of a playlist", async () => {
  const html = "<!doctype html><html><body>Please log in</body></html>";
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null },
    url,
    text: async () => html,
    arrayBuffer: async () => new TextEncoder().encode(html).buffer,
  });
  let saved = 0;
  await assert.rejects(
    () => Engine.download({
      playlistUrl: "https://media.test/playlist.m3u8?sig=secret",
      fetch: fakeFetch,
      hlsParser: HLSParser,
      saveBlob: async () => { saved++; return { filename: "x" }; },
    }),
    (err) => {
      assert.match(err.message, /not a master or media HLS playlist/);
      assert.match(err.message, /media\.test\/playlist\.m3u8/);
      assert.match(err.message, /HTTP 200/);
      assert.match(err.message, /text\/html/);
      assert.match(err.message, /body: html/);
      assert.doesNotMatch(err.message, /sig=secret/);
      return true;
    }
  );
  assert.equal(saved, 0);
});

test("download saves direct MP4 recording parts individually", async () => {
  const makeMp4 = (n) => new Uint8Array([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0,105,115,111,109,97,118,99,49,n]);
  const part1 = makeMp4(1);
  const part2 = makeMp4(2);
  const fakeFetch = async (url) => {
    const bytes = url.includes("part1") ? part1 : part2;
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => name.toLowerCase() === "content-type" ? "video/mp4" : null },
      url,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      text: async () => "",
    };
  };
  const saved = [];
  const result = await Engine.download({
    parts: ["https://media.test/part1.mp4?token=a", "https://media.test/part2.mp4?token=b"],
    title: "Class 72637 Session",
    fetch: fakeFetch,
    hlsParser: HLSParser,
    remuxModule: {
      inspectMp4(bytes) {
        return {
          fragmented: false,
          hasAudio: true,
          hasVideo: true,
          movieDuration: bytes[bytes.length - 1] === 1 ? 10 : 20,
          videoHeight: 720,
        };
      },
      remuxStandard() { throw new Error("must not merge direct MP4 parts"); },
    },
    saveBlob: async (_api, blob, filename) => {
      saved.push({ blob, filename });
      return { downloadId: saved.length, filename };
    },
  });

  assert.equal(result.kind, "mp4-parts");
  assert.equal(result.partCount, 2);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].filename, "Scaler/Class 72637 Session - Part 1 - 720p.mp4");
  assert.equal(saved[1].filename, "Scaler/Class 72637 Session - Part 2 - 720p.mp4");
  assert.equal(saved[0].blob.size, part1.length);
  assert.equal(saved[1].blob.size, part2.length);
  assert.equal(result.duration, 30);
});
