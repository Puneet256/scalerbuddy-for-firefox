"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const MP4Assembler = require("../lib/mp4-assembler.js");

function box(type, content) {
  const b = Buffer.alloc(8 + content.length);
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, "latin1");
  content.copy(b, 8);
  return b;
}

function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return b;
}

// Minimal fMP4 init segment shaped like mux.js output:
// ftyp + moov(mvhd + trak(tkhd, mdia(mdhd))_video + trak(tkhd, mdia(mdhd))_audio) + mdat
function makeInit() {
  const ftyp = box("ftyp", Buffer.from("isom\x00\x00\x02\x00isomavc1", "latin1"));

  const mvhd = box(
    "mvhd",
    Buffer.concat([
      u32(0), // version 0 + flags
      u32(0), // creation
      u32(0), // modification
      u32(90000), // movie timescale
      u32(0xffffffff), // duration: unknown
      Buffer.alloc(80),
    ])
  );

  function trak(timescale, handler) {
    const tkhd = box(
      "tkhd",
      Buffer.concat([
        u32(0),
        u32(0),
        u32(0),
        u32(1),
        u32(0),
        u32(0xffffffff), // duration: unknown (movie timescale)
        Buffer.alloc(60),
      ])
    );
    const mdhd = box(
      "mdhd",
      Buffer.concat([
        u32(0),
        u32(0),
        u32(0),
        u32(timescale), // media timescale
        u32(0xffffffff), // duration: unknown
        Buffer.from([0x55, 0xc4]), // language "und"
        u32(0),
      ])
    );
    const hdlr = box("hdlr", Buffer.concat([u32(0), u32(0), Buffer.from(handler, "latin1"), Buffer.alloc(13)]));
    const mdia = box("mdia", Buffer.concat([mdhd, hdlr]));
    return box("trak", Buffer.concat([tkhd, mdia]));
  }

  const moov = box("moov", Buffer.concat([mvhd, trak(90000, "vide"), trak(24000, "soun")]));
  const mdat = box("mdat", Buffer.alloc(16, 0xaa));
  return new Uint8Array(Buffer.concat([ftyp, moov, mdat]));
}

function readBoxes(bytes, start, end) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = dv.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    out.push({ type, pos, size, content: pos + 8, end: pos + size });
    pos += size;
  }
  return out;
}

test("patchInitDuration fills mvhd, tkhd and mdhd durations without mutating input", () => {
  const init = makeInit();
  const before = Buffer.from(init);
  const patched = MP4Assembler.patchInitDuration(init, 510);

  assert.deepEqual(Buffer.from(init), before, "source must stay untouched");
  assert.equal(patched.byteLength, init.byteLength);

  const dv = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  const top = readBoxes(patched, 0, patched.length);
  assert.deepEqual(top.map((b) => b.type), ["ftyp", "moov", "mdat"]);

  const moov = top[1];
  const children = readBoxes(patched, moov.content, moov.end);
  const mvhd = children.find((b) => b.type === "mvhd");
  assert.equal(dv.getUint32(mvhd.content + 12), 90000, "movie timescale preserved");
  assert.equal(dv.getUint32(mvhd.content + 16), 510 * 90000, "mvhd duration");

  const traks = children.filter((b) => b.type === "trak");
  assert.equal(traks.length, 2);

  const tkhdDurations = traks.map((trak) => {
    const kids = readBoxes(patched, trak.content, trak.end);
    const tkhd = kids.find((b) => b.type === "tkhd");
    return dv.getUint32(tkhd.content + 20);
  });
  assert.deepEqual(tkhdDurations, [510 * 90000, 510 * 90000], "tkhd uses movie timescale");

  const mdhdInfo = traks.map((trak) => {
    const kids = readBoxes(patched, trak.content, trak.end);
    const mdia = kids.find((b) => b.type === "mdia");
    const mdiaKids = readBoxes(patched, mdia.content, mdia.end);
    const mdhd = mdiaKids.find((b) => b.type === "mdhd");
    return {
      timescale: dv.getUint32(mdhd.content + 12),
      duration: dv.getUint32(mdhd.content + 16),
      handler: mdiaKids
        .find((b) => b.type === "hdlr")
        .type,
      handlerType: Buffer.from(patched.subarray(
        mdiaKids.find((b) => b.type === "hdlr").content + 8,
        mdiaKids.find((b) => b.type === "hdlr").content + 12
      )).toString("latin1"),
    };
  });
  assert.equal(mdhdInfo[0].handlerType, "vide");
  assert.equal(mdhdInfo[0].duration, 510 * 90000);
  assert.equal(mdhdInfo[1].handlerType, "soun");
  assert.equal(mdhdInfo[1].timescale, 24000);
  assert.equal(mdhdInfo[1].duration, 510 * 24000);

  // mdat payload untouched
  const mdat = top[2];
  assert.equal(patched[mdat.content], 0xaa);
});

test("patchInitDuration ignores invalid durations", () => {
  const init = makeInit();
  assert.deepEqual(Array.from(MP4Assembler.patchInitDuration(init, 0)), Array.from(init));
  assert.deepEqual(Array.from(MP4Assembler.patchInitDuration(init, NaN)), Array.from(init));
});

test("detects TS sync bytes", () => {
  const ts = new Uint8Array(600);
  ts[0] = 0x47;
  ts[188] = 0x47;
  ts[376] = 0x47;
  assert.equal(MP4Assembler.looksLikeTs(ts), true);

  const notTs = new Uint8Array(600);
  notTs.fill(0x21);
  assert.equal(MP4Assembler.looksLikeTs(notTs), false);
  assert.equal(MP4Assembler.looksLikeTs(new Uint8Array(100)), false);
});

test("inspectMp4Init detects audio and video handlers", () => {
  const init = makeInit();
  assert.deepEqual(MP4Assembler.inspectMp4Init(init), { hasAudio: true, hasVideo: true });

  const videoOnly = makeInit();
  // Rename the audio handler from "soun" to "xxxx".
  const idx = Buffer.from(videoOnly).indexOf("soun");
  assert.ok(idx > 0);
  videoOnly.set(Buffer.from("xxxx", "latin1"), idx);
  assert.deepEqual(MP4Assembler.inspectMp4Init(videoOnly), { hasAudio: false, hasVideo: true });
});
