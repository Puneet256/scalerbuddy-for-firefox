"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const HLSParser = require("../lib/hls-parser.js");

test("detects master and media playlists", () => {
  const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nstream_0.m3u8\n";
  const media = "#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
  assert.equal(HLSParser.isMaster(master), true);
  assert.equal(HLSParser.isMedia(master), false);
  assert.equal(HLSParser.isMaster(media), false);
  assert.equal(HLSParser.isMedia(media), true);
});

test("parses a master playlist with variants and separate audio", () => {
  const master = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360,CODECS="avc1.4d401e"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",FRAME-RATE=30.000
720p/index.m3u8?token=abc
`;
  const parsed = HLSParser.parseMaster(master, "https://media.scaler.com/rec/1/master.m3u8");
  assert.equal(parsed.variants.length, 2);
  assert.deepEqual(parsed.variants[0], {
    url: "https://media.scaler.com/rec/1/360p/index.m3u8",
    bandwidth: 400000,
    averageBandwidth: null,
    resolution: { width: 640, height: 360 },
    frameRate: null,
    codecs: "avc1.4d401e",
    audioGroup: null,
    videoGroup: null,
    name: null,
    order: 0,
  });
  assert.equal(parsed.variants[1].url, "https://media.scaler.com/rec/1/720p/index.m3u8?token=abc");
  assert.equal(parsed.variants[1].resolution.height, 720);
  assert.equal(parsed.variants[1].codecs, "avc1.4d401f,mp4a.40.2");
  assert.equal(parsed.variants[1].frameRate, "30.000");
  assert.equal(parsed.audioRenditions.length, 1);
  assert.equal(parsed.audioRenditions[0].uri, "https://media.scaler.com/rec/1/audio/index.m3u8");
  assert.equal(parsed.audioRenditions[0].isDefault, true);
});

test("parses media playlist segments, keys, maps and byte ranges", () => {
  const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001
#EXTINF:6.0,
seg100.m4s
#EXTINF:6.0,
seg101.m4s
#EXT-X-KEY:METHOD=NONE
#EXT-X-BYTERANGE:500@1000
#EXTINF:4.0,
seg102.ts
#EXT-X-BYTERANGE:300
#EXTINF:4.0,
seg102.ts
#EXT-X-ENDLIST
`;
  const parsed = HLSParser.parseMedia(media, "https://media.scaler.com/rec/1/stream.m3u8");
  assert.equal(parsed.segments.length, 4);
  assert.equal(parsed.endList, true);
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.mediaSequence, 100);
  assert.equal(parsed.targetDuration, 6);

  const [s0, s1, s2, s3] = parsed.segments;
  assert.equal(s0.url, "https://media.scaler.com/rec/1/seg100.m4s");
  assert.equal(s0.sequence, 100);
  assert.equal(s0.duration, 6);
  assert.equal(s0.key.method, "AES-128");
  assert.equal(s0.key.uri, "https://media.scaler.com/rec/1/key.bin");
  assert.equal(s0.key.iv, "0x00000000000000000000000000000001");
  assert.equal(s0.map.url, "https://media.scaler.com/rec/1/init.mp4");
  assert.equal(s1.sequence, 101);
  assert.equal(s1.key.method, "AES-128");
  assert.equal(s2.sequence, 102);
  assert.equal(s2.key, null);
  assert.deepEqual(s2.byterange, { offset: 1000, length: 500 });
  assert.deepEqual(s3.byterange, { offset: 1500, length: 300 });
});

test("live playlist has endList false; AES-128 key persists across segments", () => {
  const media = `#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/k"
#EXTINF:2,
a.ts
#EXTINF:2,
b.ts
`;
  const parsed = HLSParser.parseMedia(media, "https://cdn.test/stream.m3u8");
  assert.equal(parsed.endList, false);
  assert.equal(parsed.isLive, true);
  assert.ok(parsed.segments.every((s) => s.key && s.key.method === "AES-128"));
});

test("rejects non-playlists", () => {
  assert.throws(() => HLSParser.parseMaster("hello", "https://x/"));
  assert.throws(() => HLSParser.parseMedia("hello", "https://x/"));
});
