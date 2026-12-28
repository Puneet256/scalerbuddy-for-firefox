"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const MP4Remux = require("../lib/mp4-remux.js");
const MP4Assembler = require("../lib/mp4-assembler.js");

// ---------------------------------------------------------------------------
// Tiny fMP4 fixture builder (matches mux.js's box layout closely enough for
// the remuxer: separate moof/mdat per track, tfhd flags 0x3a-style defaults or
// per-sample trun rows).
// ---------------------------------------------------------------------------
function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return b;
}

function i32(value) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value | 0, 0);
  return b;
}

function u16(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(value & 0xffff, 0);
  return b;
}

function i16(value) {
  const b = Buffer.alloc(2);
  b.writeInt16BE(value | 0, 0);
  return b;
}

function box(type, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, "latin1");
  body.copy(b, 8);
  return b;
}

function fullBox(type, version, flags, body) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(((version << 24) | (flags & 0xffffff)) >>> 0, 0);
  return box(type, Buffer.concat([head, body]));
}

function matrix() {
  return Buffer.concat([
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
  ]);
}

function makeTrak({ id, timescale, handler, width = 0, height = 0, volume = 0 }) {
  const tkhd = fullBox("tkhd", 0, 3, Buffer.concat([
    u32(0), u32(0), u32(id), u32(0), u32(0xffffffff), u32(0), u32(0),
    i16(0), i16(0), i16(volume), i16(0), matrix(),
    u32(width * 65536), u32(height * 65536),
  ]));
  const mdhd = fullBox("mdhd", 0, 0, Buffer.concat([
    u32(0), u32(0), u32(timescale), u32(0xffffffff), u16(0x55c4), u16(0),
  ]));
  const hdlr = fullBox("hdlr", 0, 0, Buffer.concat([u32(0), Buffer.from(handler, "latin1"), Buffer.alloc(12)]));
  const stsd = fullBox("stsd", 0, 0, Buffer.concat([u32(1), box(handler === "vide" ? "avc1" : "mp4a", Buffer.alloc(16))]));
  const stbl = box("stbl", stsd);
  const mediaHeader = handler === "vide"
    ? fullBox("vmhd", 0, 1, Buffer.alloc(8))
    : fullBox("smhd", 0, 0, Buffer.alloc(4));
  const minf = box("minf", Buffer.concat([mediaHeader, stbl]));
  const mdia = box("mdia", Buffer.concat([mdhd, hdlr, minf]));
  return box("trak", Buffer.concat([tkhd, mdia]));
}

function makeInit() {
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom", "latin1"), u32(0x200), Buffer.from("isomavc1", "latin1")]));
  const mvhd = fullBox("mvhd", 0, 0, Buffer.concat([
    u32(0), u32(0), u32(90000), u32(0xffffffff), u32(0x00010000),
    u16(0x0100), u16(0), u32(0), u32(0), matrix(),
    u32(0), u32(0), u32(0), u32(0), u32(0), u32(0), u32(300),
  ]));
  const video = makeTrak({ id: 256, timescale: 90000, handler: "vide", width: 1280, height: 720 });
  const audio = makeTrak({ id: 257, timescale: 48000, handler: "soun", volume: 0x0100 });

  function trex(trackId) {
    return fullBox("trex", 0, 0, Buffer.concat([u32(trackId), u32(1), u32(0), u32(0), u32(0)]));
  }
  const mvex = box("mvex", Buffer.concat([trex(256), trex(257)]));
  const moov = box("moov", Buffer.concat([mvhd, video, audio, mvex]));
  return Buffer.concat([ftyp, moov]);
}

function makeFragment({ seq = 0, trackId, tfdt, samples, perSampleFlags = false, perSampleCto = false }) {
  for (const s of samples) assert.equal(s.data.length, s.size, "test fixture sample data/size mismatch");

  const trunFlags = 0x001 | 0x100 | 0x200 |
    (perSampleFlags ? 0x400 : 0) | (perSampleCto ? 0x800 : 0);
  const mfhd = fullBox("mfhd", 0, 0, u32(seq));
  const tfhd = fullBox("tfhd", 0, 0x2, Buffer.concat([u32(trackId), u32(1)])); // sample-description-index-present
  const tfdtBox = fullBox("tfdt", 0, 0, u32(tfdt));

  function buildTrun(dataOffset) {
    const rows = [u32(trunFlags), u32(samples.length), i32(dataOffset)];
    for (const s of samples) {
      rows.push(u32(s.duration));
      rows.push(u32(s.size));
      if (perSampleFlags) rows.push(u32(s.flags || 0));
      if (perSampleCto) rows.push(i32(s.cto || 0));
    }
    return box("trun", Buffer.concat(rows));
  }

  function buildMoof(trun) {
    return box("moof", Buffer.concat([mfhd, box("traf", Buffer.concat([tfhd, tfdtBox, trun]))]));
  }

  let moof = buildMoof(buildTrun(0));
  moof = buildMoof(buildTrun(moof.length + 8));
  const mdat = box("mdat", Buffer.concat(samples.map((s) => s.data)));
  return Buffer.concat([moof, mdat]);
}

function sample(duration, bytes, extra) {
  return { duration, size: bytes.length, data: Buffer.from(bytes), ...(extra || {}) };
}

function sampleBytes(base, count) {
  const b = Buffer.alloc(count);
  for (let i = 0; i < count; i++) b[i] = (base + i) & 0xff;
  return b;
}

function fixtureFragments() {
  const audio1 = makeFragment({
    seq: 0,
    trackId: 257,
    tfdt: 2000,
    samples: [
      sample(1024, sampleBytes(0xa0, 2)),
      sample(1024, sampleBytes(0xa2, 3)),
      sample(1024, sampleBytes(0xa5, 4)),
      sample(1024, sampleBytes(0xa9, 5)),
    ],
  });
  const video1 = makeFragment({
    seq: 0,
    trackId: 256,
    tfdt: 0,
    perSampleFlags: true,
    perSampleCto: true,
    samples: [
      sample(3000, sampleBytes(0x10, 5), { flags: 0x02000000, cto: 6000 }),
      sample(3000, sampleBytes(0x20, 4), { flags: 0x01010000, cto: 3000 }),
      sample(3000, sampleBytes(0x30, 3), { flags: 0x01010000, cto: 0 }),
    ],
  });
  const audio2 = makeFragment({
    seq: 1,
    trackId: 257,
    tfdt: 6096,
    samples: [
      sample(1024, sampleBytes(0xb0, 6)),
      sample(1024, sampleBytes(0xb6, 7)),
    ],
  });
  const video2 = makeFragment({
    seq: 1,
    trackId: 256,
    tfdt: 9000,
    perSampleFlags: true,
    perSampleCto: true,
    samples: [
      sample(3000, sampleBytes(0x40, 6), { flags: 0x02000000, cto: 3000 }),
      sample(3000, sampleBytes(0x50, 7), { flags: 0x01010000, cto: 0 }),
    ],
  });
  return { audio1, video1, audio2, video2 };
}

// ---------------------------------------------------------------------------
// Output inspection helpers
// ---------------------------------------------------------------------------
function readBoxes(buf, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = buf.readUInt32BE(pos);
    assert.ok(size >= 8 && pos + size <= end, "valid box size at " + pos);
    out.push({
      type: buf.toString("latin1", pos + 4, pos + 8),
      start: pos,
      content: pos + 8,
      end: pos + size,
      size,
    });
    pos += size;
  }
  assert.equal(pos, end, "boxes must cover the whole buffer");
  return out;
}

function childBoxes(buf, parent) {
  return readBoxes(buf, parent.content, parent.end);
}

function needBox(buf, parent, type) {
  const found = childBoxes(buf, parent).find((b) => b.type === type);
  assert.ok(found, "missing box " + type);
  return found;
}

function parseElst(buf, b) {
  const v = buf[b.content];
  const count = buf.readUInt32BE(b.content + 4);
  let p = b.content + 8;
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (v === 1) {
      entries.push({ duration: Number(buf.readBigUInt64BE(p)), mediaTime: Number(buf.readBigInt64BE(p + 8)) });
      p += 20;
    } else {
      entries.push({ duration: buf.readUInt32BE(p), mediaTime: buf.readInt32BE(p + 4) });
      p += 12;
    }
  }
  return entries;
}

function parseStts(buf, b) {
  const count = buf.readUInt32BE(b.content + 4);
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push([buf.readUInt32BE(b.content + 8 + i * 8), buf.readUInt32BE(b.content + 12 + i * 8)]);
  }
  return entries;
}

function parseCtts(buf, b) {
  const v = buf[b.content];
  const count = buf.readUInt32BE(b.content + 4);
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push([
      buf.readUInt32BE(b.content + 8 + i * 8),
      v === 1 ? buf.readInt32BE(b.content + 12 + i * 8) : buf.readUInt32BE(b.content + 12 + i * 8),
    ]);
  }
  return entries;
}

function parseOutput(out) {
  const top = readBoxes(out, 0, out.length);
  const ftyp = top.find((b) => b.type === "ftyp");
  const moov = top.find((b) => b.type === "moov");
  const mdat = top.find((b) => b.type === "mdat");
  assert.ok(ftyp && moov && mdat, "ftyp + moov + mdat must exist");
  assert.deepEqual(top.map((b) => b.type), ["ftyp", "moov", "mdat"]);

  const mvhdBox = needBox(out, moov, "mvhd");
  const mvVersion = out[mvhdBox.content];
  const movieTimescale = out.readUInt32BE(mvhdBox.content + (mvVersion === 1 ? 20 : 12));
  const movieDuration = mvVersion === 1
    ? Number(out.readBigUInt64BE(mvhdBox.content + 24))
    : out.readUInt32BE(mvhdBox.content + 16);

  const tracks = childBoxes(out, moov).filter((b) => b.type === "trak").map((trak) => {
    const tkhdBox = needBox(out, trak, "tkhd");
    const tkhdV = out[tkhdBox.content];
    const trackId = out.readUInt32BE(tkhdBox.content + (tkhdV === 1 ? 20 : 12));
    const tkhdDuration = tkhdV === 1
      ? Number(out.readBigUInt64BE(tkhdBox.content + 28))
      : out.readUInt32BE(tkhdBox.content + 20);
    const width = out.readUInt32BE(tkhdBox.end - 8) / 65536;
    const height = out.readUInt32BE(tkhdBox.end - 4) / 65536;

    const edts = childBoxes(out, trak).find((b) => b.type === "edts");
    const elst = edts ? parseElst(out, needBox(out, edts, "elst")) : null;

    const mdia = needBox(out, trak, "mdia");
    const mdhdBox = needBox(out, mdia, "mdhd");
    const mdV = out[mdhdBox.content];
    const mdhd = {
      timescale: out.readUInt32BE(mdhdBox.content + (mdV === 1 ? 20 : 12)),
      duration: mdV === 1
        ? Number(out.readBigUInt64BE(mdhdBox.content + 24))
        : out.readUInt32BE(mdhdBox.content + 16),
    };
    const hdlrBox = needBox(out, mdia, "hdlr");
    const handler = out.toString("latin1", hdlrBox.content + 8, hdlrBox.content + 12);
    const minf = needBox(out, mdia, "minf");
    const stbl = needBox(out, minf, "stbl");

    const stts = parseStts(out, needBox(out, stbl, "stts"));
    const cttsBox = childBoxes(out, stbl).find((b) => b.type === "ctts");
    const ctts = cttsBox ? parseCtts(out, cttsBox) : null;
    const stssBox = childBoxes(out, stbl).find((b) => b.type === "stss");
    let stss = null;
    if (stssBox) {
      const n = out.readUInt32BE(stssBox.content + 4);
      stss = [];
      for (let i = 0; i < n; i++) stss.push(out.readUInt32BE(stssBox.content + 8 + i * 4));
    }
    const stscBox = needBox(out, stbl, "stsc");
    const stsc = [];
    for (let i = 0; i < out.readUInt32BE(stscBox.content + 4); i++) {
      const p = stscBox.content + 8 + i * 12;
      stsc.push([out.readUInt32BE(p), out.readUInt32BE(p + 4), out.readUInt32BE(p + 8)]);
    }
    const stszBox = needBox(out, stbl, "stsz");
    const fixedSize = out.readUInt32BE(stszBox.content + 4);
    const sampleCount = out.readUInt32BE(stszBox.content + 8);
    const sizes = [];
    for (let i = 0; i < sampleCount; i++) {
      sizes.push(fixedSize || out.readUInt32BE(stszBox.content + 12 + i * 4));
    }
    const stcoBox = childBoxes(out, stbl).find((b) => b.type === "stco" || b.type === "co64");
    assert.ok(stcoBox, "stco/co64 must exist");
    const offsets = [];
    for (let i = 0; i < out.readUInt32BE(stcoBox.content + 4); i++) {
      offsets.push(stcoBox.type === "co64"
        ? Number(out.readBigUInt64BE(stcoBox.content + 8 + i * 8))
        : out.readUInt32BE(stcoBox.content + 8 + i * 4));
    }

    return {
      trackId, tkhdDuration, width, height, elst, mdhd, handler,
      stts, ctts, stss, stsc, sizes, offsets, stcoType: stcoBox.type,
    };
  });

  return { ftyp, moov, mdat, movieTimescale, movieDuration, tracks, top };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test("remux repacks separate per-track fragments into a standard MP4 with correct tables and payloads", () => {
  const { audio1, video1, audio2, video2 } = fixtureFragments();
  const parts = [makeInit(), audio1, video1, audio2, video2];
  const result = MP4Remux.remux(parts);

  assert.equal(result.hasAudio, true);
  assert.equal(result.hasVideo, true);
  assert.equal(result.moofCount, 4);
  assert.equal(result.trafCount, 4);
  assert.equal(result.chunkCount, 4);
  assert.equal(result.emptyFragments, 0);
  assert.equal(result.tfdtBackwards, 0);
  assert.equal(result.useCo64, false);
  assert.equal(result.movieTimescale, 90000);
  assert.equal(result.movieDuration, 17250 / 90000);
  assert.equal(result.totalPayload, 52);

  const out = Buffer.concat(result.parts.map((p) => Buffer.from(p)));
  assert.equal(result.outputSize, out.length);
  const parsed = parseOutput(out);

  assert.equal(parsed.ftyp.size, 32);
  assert.equal(out.toString("latin1", parsed.ftyp.content, parsed.ftyp.content + 4), "isom");
  assert.equal(parsed.movieTimescale, 90000);
  assert.equal(parsed.movieDuration, 17250);
  assert.equal(parsed.mdat.size, 8 + 52);

  assert.equal(parsed.tracks.length, 2);
  const [video, audio] = parsed.tracks;

  // Interleaved chunk order is source order: audio1, video1, audio2, video2.
  const start = parsed.mdat.content;
  const expectedPayload = Buffer.concat([
    sampleBytes(0xa0, 2), sampleBytes(0xa2, 3), sampleBytes(0xa5, 4), sampleBytes(0xa9, 5),
    sampleBytes(0x10, 5), sampleBytes(0x20, 4), sampleBytes(0x30, 3),
    sampleBytes(0xb0, 6), sampleBytes(0xb6, 7),
    sampleBytes(0x40, 6), sampleBytes(0x50, 7),
  ]);
  assert.deepEqual(out.subarray(parsed.mdat.content, parsed.mdat.end), expectedPayload);

  // Video track.
  assert.equal(video.handler, "vide");
  assert.equal(video.trackId, 256);
  assert.equal(video.width, 1280);
  assert.equal(video.height, 720);
  assert.equal(video.tkhdDuration, 17250);
  assert.deepEqual(video.elst, [
    { duration: 2250, mediaTime: -1 },
    { duration: 15000, mediaTime: 6000 },
  ]);
  assert.deepEqual(video.mdhd, { timescale: 90000, duration: 15000 });
  assert.deepEqual(video.stts, [[5, 3000]]);
  assert.deepEqual(video.ctts, [[1, 6000], [1, 3000], [1, 0], [1, 3000], [1, 0]]);
  assert.deepEqual(video.stss, [1, 4]);
  assert.deepEqual(video.stsc, [[1, 3, 1], [2, 2, 1]]);
  assert.deepEqual(video.sizes, [5, 4, 3, 6, 7]);
  assert.deepEqual(video.offsets, [start + 14, start + 39]);
  assert.deepEqual(out.subarray(start + 14, start + 26), Buffer.concat([
    sampleBytes(0x10, 5), sampleBytes(0x20, 4), sampleBytes(0x30, 3),
  ]));
  assert.deepEqual(out.subarray(start + 39, start + 52), Buffer.concat([
    sampleBytes(0x40, 6), sampleBytes(0x50, 7),
  ]));

  // Audio track.
  assert.equal(audio.handler, "soun");
  assert.equal(audio.trackId, 257);
  assert.equal(audio.tkhdDuration, 11520);
  assert.deepEqual(audio.elst, [{ duration: 11520, mediaTime: 0 }]);
  assert.deepEqual(audio.mdhd, { timescale: 48000, duration: 6144 });
  assert.deepEqual(audio.stts, [[6, 1024]]);
  assert.equal(audio.ctts, null);
  assert.equal(audio.stss, null);
  assert.deepEqual(audio.stsc, [[1, 4, 1], [2, 2, 1]]);
  assert.deepEqual(audio.sizes, [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(audio.offsets, [start, start + 26]);
  assert.deepEqual(out.subarray(start, start + 14), sampleBytes(0xa0, 14));
  assert.deepEqual(out.subarray(start + 26, start + 39), sampleBytes(0xb0, 13));

  // Stats.
  assert.equal(result.tracks.length, 2);
  assert.deepEqual(
    result.tracks.map((t) => ({
      handler: t.handler, samples: t.sampleCount, chunks: t.chunkCount,
      fragments: t.fragmentCount, sync: t.syncSampleCount, payload: t.payloadBytes,
    })),
    [
      { handler: "vide", samples: 5, chunks: 2, fragments: 2, sync: 2, payload: 25 },
      { handler: "soun", samples: 6, chunks: 2, fragments: 2, sync: 0, payload: 27 },
    ]
  );
  assert.equal(result.tracks[0].duration, 15000 / 90000);
  assert.equal(result.tracks[0].startDelay, 2250 / 90000);
  assert.equal(result.tracks[1].duration, 6144 / 48000);
  assert.equal(result.tracks[1].startDelay, 0);
});

test("remux concatenates multiple independent parts into one continuous standard MP4", () => {
  const part1 = fixtureFragments();
  const audioPart2a = makeFragment({
    seq: 0,
    trackId: 257,
    tfdt: 0,
    samples: [sample(1024, sampleBytes(0xc0, 3)), sample(1024, sampleBytes(0xc3, 2))],
  });
  const videoPart2a = makeFragment({
    seq: 0,
    trackId: 256,
    tfdt: 0,
    perSampleFlags: true,
    perSampleCto: true,
    samples: [
      sample(3000, sampleBytes(0x60, 4), { flags: 0x02000000, cto: 3000 }),
      sample(3000, sampleBytes(0x64, 3), { flags: 0x01010000, cto: 0 }),
    ],
  });
  const audioPart2b = makeFragment({
    seq: 1,
    trackId: 257,
    tfdt: 2048,
    samples: [sample(1024, sampleBytes(0xc5, 2))],
  });
  const videoPart2b = makeFragment({
    seq: 1,
    trackId: 256,
    tfdt: 6000,
    perSampleFlags: true,
    perSampleCto: true,
    samples: [sample(3000, sampleBytes(0x67, 5), { flags: 0x01010000, cto: 0 })],
  });

  // Each recording part carries its own init segment and timeline that starts
  // from zero again (tfdt restarts); the merged file must expose one moov and
  // one continuous timeline per track with no backwards jumps.
  const parts = [
    makeInit(), part1.audio1, part1.video1, part1.audio2, part1.video2,
    makeInit(), audioPart2a, videoPart2a, audioPart2b, videoPart2b,
  ];
  const result = MP4Remux.remux(parts);

  assert.equal(result.hasAudio, true);
  assert.equal(result.hasVideo, true);
  assert.equal(result.sectionCount, 2);
  assert.equal(result.tfdtBackwards, 0);
  assert.equal(result.emptyFragments, 0);
  assert.equal(result.moofCount, 8);
  assert.equal(result.trafCount, 8);
  assert.equal(result.chunkCount, 8);
  assert.equal(result.totalPayload, 52 + 19);
  assert.equal(result.movieDuration, 26250 / 90000);

  const out = Buffer.concat(result.parts.map((p) => Buffer.from(p)));
  assert.equal(result.outputSize, out.length);
  const parsed = parseOutput(out);
  assert.equal(parsed.tracks.length, 2);
  const [video, audio] = parsed.tracks;

  assert.equal(video.handler, "vide");
  assert.deepEqual(video.stts, [[8, 3000]]);
  assert.deepEqual(video.ctts, [
    [1, 6000], [1, 3000], [1, 0], [1, 3000], [1, 0], [1, 3000], [2, 0],
  ]);
  assert.deepEqual(video.stss, [1, 4, 6]);
  assert.deepEqual(video.sizes, [5, 4, 3, 6, 7, 4, 3, 5]);
  assert.deepEqual(video.mdhd, { timescale: 90000, duration: 24000 });
  assert.equal(video.tkhdDuration, 26250);

  assert.equal(audio.handler, "soun");
  assert.deepEqual(audio.stts, [[9, 1024]]);
  assert.equal(audio.ctts, null);
  assert.deepEqual(audio.sizes, [2, 3, 4, 5, 6, 7, 3, 2, 2]);
  assert.deepEqual(audio.mdhd, { timescale: 48000, duration: 9216 });

  // All source chunks are interleaved in order and every sample byte from
  // both parts survives unchanged.
  const payload = out.subarray(parsed.mdat.content, parsed.mdat.end);
  const expectedPayload = Buffer.concat([
    sampleBytes(0xa0, 14),
    sampleBytes(0x10, 5), sampleBytes(0x20, 4), sampleBytes(0x30, 3),
    sampleBytes(0xb0, 13),
    sampleBytes(0x40, 6), sampleBytes(0x50, 7),
    sampleBytes(0xc0, 5),
    sampleBytes(0x60, 7),
    sampleBytes(0xc5, 2),
    sampleBytes(0x67, 5),
  ]);
  assert.deepEqual(payload, expectedPayload);

  assert.equal(result.tracks.length, 2);
  const videoStats = result.tracks.find((t) => t.handler === "vide");
  const audioStats = result.tracks.find((t) => t.handler === "soun");
  assert.equal(videoStats.sampleCount, 8);
  assert.equal(videoStats.chunkCount, 4);
  assert.equal(audioStats.sampleCount, 9);
  assert.equal(audioStats.chunkCount, 4);
  assert.ok(Math.abs(videoStats.duration - 24000 / 90000) < 1e-9);
});

test("remux refuses to merge parts whose codec configuration differs", () => {
  const { audio1, video1 } = fixtureFragments();
  const init2 = Buffer.from(makeInit());
  const avc1 = init2.lastIndexOf(Buffer.from("avc1", "latin1"));
  assert.ok(avc1 > 0);
  init2[avc1 + 16] ^= 0xff; // change a byte inside the video sample entry (stsd)

  assert.throws(
    () => MP4Remux.remux([makeInit(), audio1, video1, init2, audio1, video1]),
    /different video encodings and cannot be merged losslessly/
  );
});

test("remux rejects fragments without an init segment and init-only input", () => {
  const { audio1 } = fixtureFragments();
  assert.throws(() => MP4Remux.remux([audio1]), /before the init segment/);
  assert.throws(() => MP4Remux.remux([makeInit()]), /No media fragments/);
  assert.throws(() => MP4Remux.remux([]), /No MP4 data/);
});

test("assembler repacks fMP4 HLS input and exposes verification stats", async () => {
  const init = new Uint8Array(makeInit());
  const { audio1, video1 } = fixtureFragments();
  let mapFetches = 0;

  const assembler = MP4Assembler.create({
    fetchMap: async () => { mapFetches++; return init; },
    getRemux: () => MP4Remux,
  });

  const mapInfo = { url: "https://example.test/init.mp4" };
  await assembler.pushSegment(new Uint8Array(audio1), { map: mapInfo, duration: 0.128 }, null);
  await assembler.pushSegment(new Uint8Array(video1), { map: mapInfo, duration: 0.128 }, null);
  assembler.finish();
  assembler.finish(); // idempotent

  const result = assembler.getResult();
  assert.equal(mapFetches, 1, "init map fetched once");
  assert.equal(result.mode, "fmp4");
  assert.equal(result.segmentCount, 2);
  assert.equal(result.totalDuration, 0.256);
  assert.equal(result.hasAudio, true);
  assert.equal(result.hasVideo, true);
  assert.ok(result.parts.length >= 3);
  assert.equal(result.remux.totalPayload, 14 + 12);
  assert.deepEqual(result.remux.tracks.map((t) => [t.handler, t.sampleCount]), [["vide", 3], ["soun", 4]]);
  assert.equal(result.remux.tfdtBackwards, 0);

  const out = Buffer.concat(result.parts.map((p) => Buffer.from(p)));
  const parsed = parseOutput(out);
  assert.equal(parsed.tracks.length, 2);
  assert.equal(parsed.movieDuration, 11250); // video 3*3000 ticks, delayed 2250 ticks after audio start
  assert.deepEqual(parsed.tracks[0].stss, [1]);

  await assert.rejects(
    () => assembler.pushSegment(new Uint8Array(audio1), { map: mapInfo, duration: 0.128 }, null),
    /already finished/
  );

  result.release();
  assert.equal(result.parts.length, 0);
  assert.equal(result.remux.totalPayload, 26, "verification stats survive release");
});
