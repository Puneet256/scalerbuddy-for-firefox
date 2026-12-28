/*
 * Repacks fragmented MP4 (fMP4) parts into one standard, non-fragmented MP4.
 *
 * Why: mux.js emits every track as its own moof/mdat pair (audio fragment,
 * then video fragment) for every HLS segment. The result is valid fMP4, but
 * VLC 3.0.x's fragmented demuxer can lose audio or stall on seeks with that
 * layout. A regular MP4 with a single moov (sample tables) and one mdat is
 * what ffmpeg/muxers normally produce and what every player handles well.
 *
 * No media bytes are re-encoded:
 *  - the init segment's mvhd/trak boxes supply codec config (stsd), track IDs,
 *    timescales and display metadata;
 *  - every moof/traf/trun becomes one chunk per track, keeping the original
 *    sample bytes (as views into the input parts) and interleaving order;
 *  - stts/ctts/stss/stsc/stsz/stco (or co64) tables are rebuilt from the
 *    fragment headers, and the final file is:
 *        ftyp + moov + mdat(sample payloads)
 *
 * Exposes `MP4Remux` in the browser and `module.exports` in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.MP4Remux = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SYNC_SAMPLE_FLAGS_MASK = 0x00010000; // sample_is_non_sync_sample
  const MAX_SAMPLES_PER_TRUN = 10000000;
  const MAX_BOX_SIZE = 0xffffffff;

  function toUint8(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(value || 0);
  }

  function viewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function readType(bytes, pos) {
    return String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
  }

  function bytesEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function typeBytes(type) {
    return [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
  }

  // -------------------------------------------------------------------------
  // Growable byte writer + small box builders
  // -------------------------------------------------------------------------
  function Writer(initialCapacity) {
    const cap = Math.max(64, initialCapacity || 256);
    this.buf = new Uint8Array(cap);
    this.dv = new DataView(this.buf.buffer);
    this.len = 0;
  }

  Writer.prototype.ensure = function (extra) {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.dv = new DataView(next.buffer);
  };

  Writer.prototype.u8 = function (value) {
    this.ensure(1);
    this.buf[this.len++] = value & 0xff;
  };

  Writer.prototype.u16 = function (value) {
    this.ensure(2);
    this.dv.setUint16(this.len, value & 0xffff);
    this.len += 2;
  };

  Writer.prototype.i16 = function (value) {
    this.ensure(2);
    this.dv.setInt16(this.len, value | 0);
    this.len += 2;
  };

  Writer.prototype.u32 = function (value) {
    this.ensure(4);
    this.dv.setUint32(this.len, value >>> 0);
    this.len += 4;
  };

  Writer.prototype.i32 = function (value) {
    this.ensure(4);
    this.dv.setInt32(this.len, value | 0);
    this.len += 4;
  };

  Writer.prototype.u64 = function (value) {
    this.ensure(8);
    this.dv.setBigUint64(this.len, BigInt(value));
    this.len += 8;
  };

  Writer.prototype.ascii = function (text) {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i++) this.buf[this.len++] = text.charCodeAt(i) & 0xff;
  };

  Writer.prototype.raw = function (bytes) {
    const b = toUint8(bytes);
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  };

  Writer.prototype.zero = function (count) {
    this.ensure(count);
    this.buf.fill(0, this.len, this.len + count);
    this.len += count;
  };

  Writer.prototype.toU8 = function () {
    return this.buf.slice(0, this.len);
  };

  function box(type, content) {
    const body = toUint8(content);
    const out = new Uint8Array(8 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.length);
    out.set(typeBytes(type), 4);
    out.set(body, 8);
    return out;
  }

  function concatBytes(list) {
    let total = 0;
    for (const part of list) total += part.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of list) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }

  function fullBox(type, version, flags, body) {
    const w = new Writer(4 + body.length);
    w.u32(((version & 0xff) << 24) | (flags & 0xffffff));
    w.raw(body);
    return box(type, w.toU8());
  }

  function zeroBytes(count) {
    return new Uint8Array(count);
  }

  // Growable typed array for per-sample columns (much leaner than JS objects).
  function NumList(Type, capacity) {
    this.Type = Type;
    this.data = new Type(Math.max(64, capacity || 64));
    this.length = 0;
  }

  NumList.prototype.ensure = function (extra) {
    const need = this.length + extra;
    if (need <= this.data.length) return;
    let cap = this.data.length * 2;
    while (cap < need) cap *= 2;
    const next = new this.Type(cap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  };

  NumList.prototype.push = function (value) {
    if (this.length === this.data.length) this.ensure(1);
    this.data[this.length++] = value;
  };

  NumList.prototype.padZeros = function (count) {
    this.ensure(count);
    this.data.fill(0, this.length, this.length + count);
    this.length += count;
  };

  // -------------------------------------------------------------------------
  // Box reading helpers
  // -------------------------------------------------------------------------
  function readBoxHeader(bytes, dv, pos, end) {
    if (pos + 8 > end) throw new Error("Truncated MP4 box header");
    let size = dv.getUint32(pos);
    const type = readType(bytes, pos + 4);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) throw new Error("Truncated MP4 box " + type);
      const big = dv.getBigUint64(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MP4 box is too large: " + type);
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) throw new Error("Malformed MP4 box " + type);
    return { type, size, header, content: pos + header, end: pos + size };
  }

  function eachBox(bytes, start, end, fn) {
    const dv = viewOf(bytes);
    let pos = start;
    while (pos + 8 <= end) {
      const b = readBoxHeader(bytes, dv, pos, end);
      fn({ type: b.type, start: pos, content: b.content, end: b.end, size: b.size, header: b.header });
      pos = b.end;
    }
    if (end - pos >= 8) throw new Error("Truncated MP4 box");
  }

  // -------------------------------------------------------------------------
  // Init segment (moov) parsing
  // -------------------------------------------------------------------------
  function parseTkhd(bytes, dv, b, track) {
    const c = b.content;
    const version = bytes[c];
    const flags = dv.getUint32(c) & 0xffffff;
    let p = c + 4;
    let creation, modification, trackId, duration;
    if (version === 1) {
      creation = Number(dv.getBigUint64(p)); p += 8;
      modification = Number(dv.getBigUint64(p)); p += 8;
      trackId = dv.getUint32(p); p += 4;
      p += 4; // reserved
      duration = Number(dv.getBigUint64(p)); p += 8;
    } else {
      creation = dv.getUint32(p); p += 4;
      modification = dv.getUint32(p); p += 4;
      trackId = dv.getUint32(p); p += 4;
      p += 4; // reserved
      duration = dv.getUint32(p); p += 4;
    }
    p += 8; // reserved[2]
    const layer = dv.getInt16(p); p += 2;
    const alternateGroup = dv.getInt16(p); p += 2;
    const volume = dv.getInt16(p); p += 2;
    p += 2; // reserved
    const matrix = [];
    for (let i = 0; i < 9; i++) { matrix.push(dv.getUint32(p)); p += 4; }
    const width = dv.getUint32(p); p += 4;
    const height = dv.getUint32(p);

    track.id = trackId;
    track.tkhdFlags = flags;
    track.tkhdCreation = creation;
    track.tkhdModification = modification;
    track.sourceTkhdDuration = duration;
    track.layer = layer;
    track.alternateGroup = alternateGroup;
    track.volume = volume;
    track.matrix = matrix;
    track.width = width;
    track.height = height;
  }

  function parseMdhd(bytes, dv, b, track) {
    const c = b.content;
    const version = bytes[c];
    if (version === 1) {
      track.mdhdCreation = Number(dv.getBigUint64(c + 4));
      track.mdhdModification = Number(dv.getBigUint64(c + 12));
      track.timescale = dv.getUint32(c + 20);
      track.sourceMdhdDuration = Number(dv.getBigUint64(c + 24));
      track.language = dv.getUint16(c + 32);
    } else {
      track.mdhdCreation = dv.getUint32(c + 4);
      track.mdhdModification = dv.getUint32(c + 8);
      track.timescale = dv.getUint32(c + 12);
      track.sourceMdhdDuration = dv.getUint32(c + 16);
      track.language = dv.getUint16(c + 20);
    }
  }

  function parseTrak(moovBytes, trakBox) {
    const dv = viewOf(moovBytes);
    const track = {
      id: 0,
      timescale: 0,
      handler: "",
      language: 0x55c4,
      tkhdFlags: 3,
      tkhdCreation: 0,
      tkhdModification: 0,
      mdhdCreation: 0,
      mdhdModification: 0,
      layer: 0,
      alternateGroup: 0,
      volume: 0,
      matrix: null,
      width: 0,
      height: 0,
      hdlrBox: null,
      mediaHeader: null,
      dinf: null,
      stsd: null,
    };

    eachBox(moovBytes, trakBox.content, trakBox.end, (b) => {
      if (b.type === "tkhd") {
        parseTkhd(moovBytes, dv, b, track);
      } else if (b.type === "mdia") {
        eachBox(moovBytes, b.content, b.end, (m) => {
          if (m.type === "mdhd") {
            parseMdhd(moovBytes, dv, m, track);
          } else if (m.type === "hdlr") {
            track.handler = readType(moovBytes, m.content + 8);
            track.hdlrBox = moovBytes.subarray(m.start, m.end);
          } else if (m.type === "minf") {
            eachBox(moovBytes, m.content, m.end, (n) => {
              if (n.type === "dinf") {
                track.dinf = moovBytes.subarray(n.start, n.end);
              } else if (n.type === "stbl") {
                eachBox(moovBytes, n.content, n.end, (s) => {
                  if (s.type === "stsd") track.stsd = moovBytes.subarray(s.start, s.end);
                });
              } else if (n.type === "vmhd" || n.type === "smhd" || n.type === "hmhd" ||
                         n.type === "nmhd" || n.type === "sthd" || n.type === "gmhd") {
                track.mediaHeader = moovBytes.subarray(n.start, n.end);
              }
            });
          }
        });
      }
    });

    if (!track.id) throw new Error("MP4 track has no track ID");
    if (!(track.timescale > 0)) throw new Error("MP4 track " + track.id + " has no media timescale");
    if (!track.handler) throw new Error("MP4 track " + track.id + " has no handler");
    if (!track.stsd) throw new Error("MP4 track " + track.id + " has no sample description (stsd)");
    if (!track.hdlrBox) throw new Error("MP4 track " + track.id + " has no hdlr box");
    if (!track.mediaHeader) {
      track.mediaHeader = defaultMediaHeader(track.handler);
    }
    if (!track.dinf) {
      track.dinf = defaultDinf();
    }
    return track;
  }

  function defaultMediaHeader(handler) {
    if (handler === "vide") {
      // vmhd: version 0, flags 1, graphicsmode 0, opcolor (0,0,0)
      const w = new Writer(12);
      w.u32(1);
      w.u16(0);
      w.u16(0); w.u16(0); w.u16(0);
      return box("vmhd", w.toU8());
    }
    if (handler === "soun") {
      // smhd: version 0, flags 0, balance 0, reserved 0
      const w = new Writer(8);
      w.u32(0);
      w.u16(0);
      w.u16(0);
      return box("smhd", w.toU8());
    }
    // nmhd: empty full box
    return box("nmhd", new Uint8Array(4));
  }

  function defaultDinf() {
    const url = fullBox("url ", 0, 1, new Uint8Array(0));
    const w = new Writer(8);
    w.u32(0); // version + flags
    w.u32(1); // entry count
    w.raw(url);
    return box("dinf", box("dref", w.toU8()));
  }

  function parseMoov(bytes) {
    const dv = viewOf(bytes);
    const init = {
      movieTimescale: 90000,
      movieCreation: 0,
      movieModification: 0,
      tracks: [],
      trackMap: new Map(),
      trex: new Map(),
    };

    eachBox(bytes, 8, bytes.length, (b) => {
      if (b.type === "mvhd") {
        const c = b.content;
        const version = bytes[c];
        if (version === 1) {
          init.movieCreation = Number(dv.getBigUint64(c + 4));
          init.movieModification = Number(dv.getBigUint64(c + 12));
          init.movieTimescale = dv.getUint32(c + 20);
        } else {
          init.movieCreation = dv.getUint32(c + 4);
          init.movieModification = dv.getUint32(c + 8);
          init.movieTimescale = dv.getUint32(c + 12);
        }
      } else if (b.type === "trak") {
        const track = parseTrak(bytes, b);
        if (init.trackMap.has(track.id)) throw new Error("Duplicate MP4 track ID " + track.id);
        init.trackMap.set(track.id, track);
        init.tracks.push(track);
      } else if (b.type === "mvex") {
        eachBox(bytes, b.content, b.end, (m) => {
          if (m.type !== "trex") return;
          const c = m.content;
          const id = dv.getUint32(c + 4);
          init.trex.set(id, {
            sdi: dv.getUint32(c + 8),
            duration: dv.getUint32(c + 12),
            size: dv.getUint32(c + 16),
            flags: dv.getUint32(c + 20),
          });
        });
      }
    });

    if (!init.tracks.length) throw new Error("MP4 init segment has no tracks");
    if (!(init.movieTimescale > 0) || init.movieTimescale > 1000000) init.movieTimescale = 90000;
    return init;
  }

  // -------------------------------------------------------------------------
  // Fragments (moof / traf / trun) parsing
  // -------------------------------------------------------------------------
  function parseTfhd(moofBytes, dv, b) {
    const c = b.content;
    const flags = dv.getUint32(c) & 0xffffff;
    let p = c + 4;
    if (p + 4 > b.end) throw new Error("Truncated tfhd box");
    const out = {
      flags,
      trackId: dv.getUint32(p),
      hasBaseDataOffset: false,
      baseDataOffset: 0,
      hasSdi: false,
      sdi: 1,
      hasDefaultDuration: false,
      defaultDuration: 0,
      hasDefaultSize: false,
      defaultSize: 0,
      hasDefaultFlags: false,
      defaultFlags: 0,
    };
    p += 4;
    if (flags & 0x000001) { out.hasBaseDataOffset = true; out.baseDataOffset = Number(dv.getBigUint64(p)); p += 8; }
    if (flags & 0x000002) { out.hasSdi = true; out.sdi = dv.getUint32(p); p += 4; }
    if (flags & 0x000008) { out.hasDefaultDuration = true; out.defaultDuration = dv.getUint32(p); p += 4; }
    if (flags & 0x000010) { out.hasDefaultSize = true; out.defaultSize = dv.getUint32(p); p += 4; }
    if (flags & 0x000020) { out.hasDefaultFlags = true; out.defaultFlags = dv.getUint32(p); p += 4; }
    if (p > b.end) throw new Error("Truncated tfhd box");
    return out;
  }

  function parseTfdt(moofBytes, dv, b) {
    const c = b.content;
    const version = moofBytes[c];
    if (version === 1) {
      if (c + 12 > b.end) throw new Error("Truncated tfdt box");
      return Number(dv.getBigUint64(c + 4));
    }
    if (c + 8 > b.end) throw new Error("Truncated tfdt box");
    return dv.getUint32(c + 4);
  }

  function handleTraf(moofBytes, dv, trafBox, moofAbsStart, partStart, totalSource, init, ctx) {
    let tfhd = null;
    let tfdt = null;
    let hasTfdt = false;
    const trunBoxes = [];

    eachBox(moofBytes, trafBox.content, trafBox.end, (b) => {
      if (b.type === "tfhd") tfhd = parseTfhd(moofBytes, dv, b);
      else if (b.type === "tfdt") { tfdt = parseTfdt(moofBytes, dv, b); hasTfdt = true; }
      else if (b.type === "trun") trunBoxes.push(b);
    });

    if (!tfhd) throw new Error("MP4 fragment traf has no tfhd");
    const track = ctx.trackStates.get(tfhd.trackId);
    if (!track) throw new Error("MP4 fragment references unknown track " + tfhd.trackId);

    const trex = init.trex.get(tfhd.trackId) || {};
    const defaultSdi = tfhd.hasSdi ? tfhd.sdi : (trex.sdi || 1);
    const defaultDuration = tfhd.hasDefaultDuration ? tfhd.defaultDuration : (trex.duration || 0);
    const defaultSize = tfhd.hasDefaultSize ? tfhd.defaultSize : (trex.size || 0);
    const defaultFlags = tfhd.hasDefaultFlags ? tfhd.defaultFlags : (trex.flags || 0);

    const samplesBefore = track.sampleCount;
    let trafSamples = 0;
    const trunSpans = [];

    for (const b of trunBoxes) {
      const c = b.content;
      if (c + 8 > b.end) throw new Error("Truncated trun box");
      const version = moofBytes[c];
      const flags = dv.getUint32(c) & 0xffffff;
      let p = c + 4;
      const count = dv.getUint32(p);
      p += 4;
      if (count > MAX_SAMPLES_PER_TRUN) throw new Error("MP4 trun has too many samples (" + count + ")");

      const hasDataOffset = !!(flags & 0x000001);
      const hasFirstSampleFlags = !!(flags & 0x000004);
      const hasDuration = !!(flags & 0x000100);
      const hasSize = !!(flags & 0x000200);
      const hasFlags = !!(flags & 0x000400);
      const hasCto = !!(flags & 0x000800);

      let dataOffset = 0;
      let firstSampleFlags = 0;
      if (hasDataOffset) { dataOffset = dv.getInt32(p); p += 4; }
      if (hasFirstSampleFlags) { firstSampleFlags = dv.getUint32(p); p += 4; }

      const perSampleBytes = 4 * ((hasDuration ? 1 : 0) + (hasSize ? 1 : 0) + (hasFlags ? 1 : 0) + (hasCto ? 1 : 0));
      if (count * perSampleBytes > b.end - p) {
        throw new Error("Truncated trun sample table");
      }

      if (hasCto && track.cts === null) {
        track.cts = new NumList(Int32Array, track.sampleCount + count);
        track.cts.padZeros(track.sampleCount);
      }

      let trunBytes = 0;
      for (let i = 0; i < count; i++) {
        let duration = defaultDuration;
        let size = defaultSize;
        let sampleFlags = defaultFlags;
        let cto = 0;

        if (hasDuration) { duration = dv.getUint32(p); p += 4; }
        if (hasSize) { size = dv.getUint32(p); p += 4; }
        if (hasFlags) {
          sampleFlags = dv.getUint32(p); p += 4;
        } else if (i === 0 && hasFirstSampleFlags) {
          sampleFlags = firstSampleFlags;
        }
        if (hasCto) {
          cto = version === 1 ? dv.getInt32(p) : dv.getUint32(p);
          p += 4;
        }

        if (!(duration > 0)) {
          throw new Error("MP4 sample has an invalid duration (track " + tfhd.trackId + ")");
        }

        if (track.cts !== null) track.cts.push(cto);
        const samplePts = track.nextDtsTicks + cto;
        if (track.minPtsTicks === null || samplePts < track.minPtsTicks) track.minPtsTicks = samplePts;
        track.nextDtsTicks += duration;
        track.durations.push(duration);
        track.sizes.push(size);
        if (track.handler === "vide") {
          if ((sampleFlags & SYNC_SAMPLE_FLAGS_MASK) === 0) {
            track.syncSamples.push(track.sampleCount + 1);
          } else {
            track.nonSyncSamples++;
          }
        }
        track.sampleCount++;
        trafSamples++;
        trunBytes += size;
      }

      trunSpans.push({ hasDataOffset, dataOffset, totalSize: trunBytes });
    }

    function rangesForBase(base) {
      let cursor = base;
      let bytes = 0;
      const ranges = [];
      for (const span of trunSpans) {
        if (span.hasDataOffset) cursor = base + span.dataOffset;
        const start = cursor;
        if (span.totalSize > 0) {
          cursor += span.totalSize;
          if (start < 0 || cursor > totalSource) return null;
          if (ranges.length && ranges[ranges.length - 1].end === start) {
            ranges[ranges.length - 1].end = cursor;
          } else {
            ranges.push({ start, end: cursor });
          }
          bytes += span.totalSize;
        }
      }
      return { ranges, bytes };
    }

    const baseCandidates = tfhd.hasBaseDataOffset
      ? [partStart + tfhd.baseDataOffset, tfhd.baseDataOffset]
      : [moofAbsStart];
    let location = null;
    for (const base of baseCandidates) {
      location = rangesForBase(base);
      if (location) break;
    }
    if (!location) {
      throw new Error("MP4 fragment sample data for track " + tfhd.trackId + " lies outside the downloaded data");
    }

    track.fragmentCount++;
    if (trafSamples === 0) track.emptyFragments++;
    if (hasTfdt) {
      if (track.firstTfdt === null) track.firstTfdt = tfdt;
      if (track.lastTfdt !== null && tfdt < track.lastTfdt) track.tfdtBackwards++;
      track.lastTfdt = tfdt;
    }

    if (trafSamples > 0) {
      const chunk = {
        track,
        sampleCount: trafSamples,
        totalBytes: location.bytes,
        ranges: location.ranges,
        sdi: defaultSdi > 0 ? defaultSdi : 1,
        outputOffset: 0,
      };
      track.chunks.push(chunk);
      ctx.chunks.push(chunk);
      track.payloadBytes += location.bytes;
      ctx.totalPayload += location.bytes;
    }
  }

  function handleMoof(moofBytes, moofAbsStart, partStart, totalSource, init, ctx) {
    ctx.moofCount++;
    const dv = viewOf(moofBytes);
    eachBox(moofBytes, 8, moofBytes.length, (b) => {
      if (b.type !== "traf") return;
      ctx.trafCount++;
      handleTraf(moofBytes, dv, b, moofAbsStart, partStart, totalSource, init, ctx);
    });
  }

  // -------------------------------------------------------------------------
  // Standard (non-fragmented) MP4 parsing
  //
  // Scaler's class-session `recordingLinks` can point directly at MP4 files
  // (the player falls back to native <video src> for non-.m3u8 URLs). These
  // helpers read a regular MP4's sample tables (stbl) and edit list so several
  // parts can be merged losslessly, or a single file can be inspected before
  // saving.
  // -------------------------------------------------------------------------
  const MAX_STANDARD_SAMPLES = 20000000;

  function parseElstBox(bytes, dv, b) {
    const c = b.content;
    if (c + 8 > b.end) throw new Error("Truncated elst box");
    const version = bytes[c];
    const count = dv.getUint32(c + 4);
    if (count > 100000) throw new Error("MP4 edit list has too many entries");
    let p = c + 8;
    const entries = [];
    for (let i = 0; i < count; i++) {
      let duration, mediaTime, rateInt, rateFrac;
      if (version === 1) {
        if (p + 20 > b.end) throw new Error("Truncated elst entry");
        duration = Number(dv.getBigUint64(p));
        mediaTime = Number(dv.getBigInt64(p + 8));
        rateInt = dv.getInt16(p + 16);
        rateFrac = dv.getInt16(p + 18);
        p += 20;
      } else {
        if (p + 12 > b.end) throw new Error("Truncated elst entry");
        duration = dv.getUint32(p);
        mediaTime = dv.getInt32(p + 4);
        rateInt = dv.getInt16(p + 8);
        rateFrac = dv.getInt16(p + 10);
        p += 12;
      }
      entries.push({ duration, mediaTime, rateInt, rateFrac });
    }
    return entries;
  }

  function parseSttsBox(bytes, dv, b, sampleCount) {
    const c = b.content;
    const entryCount = dv.getUint32(c + 4);
    if (entryCount > 10000000) throw new Error("MP4 stts table has too many entries");
    let p = c + 8;
    let total = 0;
    const entries = [];
    for (let i = 0; i < entryCount; i++) {
      if (p + 8 > b.end) throw new Error("Truncated stts entry");
      const count = dv.getUint32(p);
      const delta = dv.getUint32(p + 4);
      p += 8;
      total += count;
      if (total > MAX_STANDARD_SAMPLES) throw new Error("MP4 track has too many samples");
      if (count > 0) entries.push({ count, delta });
    }
    if (total !== sampleCount) {
      throw new Error(`MP4 duration table covers ${total} samples but sample size table has ${sampleCount}`);
    }
    const durations = new Uint32Array(total);
    let o = 0;
    for (const e of entries) {
      durations.fill(e.delta, o, o + e.count);
      o += e.count;
    }
    return durations;
  }

  function parseCttsBox(bytes, dv, b, sampleCount) {
    const c = b.content;
    const version = bytes[c];
    const entryCount = dv.getUint32(c + 4);
    if (entryCount > 10000000) throw new Error("MP4 ctts table has too many entries");
    let p = c + 8;
    let total = 0;
    const entries = [];
    for (let i = 0; i < entryCount; i++) {
      if (p + 8 > b.end) throw new Error("Truncated ctts entry");
      const count = dv.getUint32(p);
      const offset = version === 1 ? dv.getInt32(p + 4) : dv.getUint32(p + 4);
      if (version !== 1 && offset > 0x7fffffff) throw new Error("MP4 composition offset is too large");
      p += 8;
      total += count;
      if (total > MAX_STANDARD_SAMPLES) throw new Error("MP4 track has too many samples");
      if (count > 0) entries.push({ count, offset: offset | 0 });
    }
    if (total !== sampleCount) {
      throw new Error(`MP4 composition table covers ${total} samples but sample size table has ${sampleCount}`);
    }
    const cts = new Int32Array(total);
    let o = 0;
    for (const e of entries) {
      cts.fill(e.offset, o, o + e.count);
      o += e.count;
    }
    return cts;
  }

  function parseStszBox(bytes, dv, b) {
    const c = b.content;
    if (c + 12 > b.end) throw new Error("Truncated stsz box");
    const fixedSize = dv.getUint32(c + 4);
    const count = dv.getUint32(c + 8);
    if (count > MAX_STANDARD_SAMPLES) throw new Error("MP4 track has too many samples");
    const sizes = new Uint32Array(count);
    if (fixedSize) {
      sizes.fill(fixedSize);
      return sizes;
    }
    if (c + 12 + count * 4 > b.end) throw new Error("Truncated stsz sample sizes");
    let p = c + 12;
    for (let i = 0; i < count; i++) {
      sizes[i] = dv.getUint32(p);
      p += 4;
    }
    return sizes;
  }

  function parseStssBox(bytes, dv, b, sampleCount) {
    const c = b.content;
    const entryCount = dv.getUint32(c + 4);
    if (c + 8 + entryCount * 4 > b.end) throw new Error("Truncated stss table");
    const sync = new Uint32Array(entryCount);
    let p = c + 8;
    for (let i = 0; i < entryCount; i++) {
      const n = dv.getUint32(p);
      if (n < 1 || n > sampleCount) throw new Error("MP4 sync sample index is out of range");
      sync[i] = n;
      p += 4;
    }
    return sync;
  }

  function parseStscBox(bytes, dv, b) {
    const c = b.content;
    const entryCount = dv.getUint32(c + 4);
    if (entryCount > 10000000) throw new Error("MP4 stsc table has too many entries");
    if (c + 8 + entryCount * 12 > b.end) throw new Error("Truncated stsc table");
    const entries = [];
    let p = c + 8;
    for (let i = 0; i < entryCount; i++) {
      entries.push({
        firstChunk: dv.getUint32(p),
        samplesPerChunk: dv.getUint32(p + 4),
        sdi: dv.getUint32(p + 8),
      });
      p += 12;
    }
    return entries;
  }

  function parseChunkOffsetsBox(bytes, dv, b, type) {
    const c = b.content;
    const entryCount = dv.getUint32(c + 4);
    if (entryCount > 10000000) throw new Error("MP4 chunk offset table has too many entries");
    const wide = type === "co64";
    if (c + 8 + entryCount * (wide ? 8 : 4) > b.end) throw new Error("Truncated chunk offset table");
    const offsets = [];
    let p = c + 8;
    for (let i = 0; i < entryCount; i++) {
      if (wide) {
        const big = dv.getBigUint64(p);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MP4 chunk offset is too large");
        offsets.push(Number(big));
        p += 8;
      } else {
        offsets.push(dv.getUint32(p));
        p += 4;
      }
    }
    return offsets;
  }

  function findStblBoxes(moovBytes, trakBox) {
    const out = {};
    eachBox(moovBytes, trakBox.content, trakBox.end, (b) => {
      if (b.type === "edts") {
        eachBox(moovBytes, b.content, b.end, (e) => {
          if (e.type === "elst") out.elst = e;
        });
      } else if (b.type === "mdia") {
        eachBox(moovBytes, b.content, b.end, (m) => {
          if (m.type !== "minf") return;
          eachBox(moovBytes, m.content, m.end, (n) => {
            if (n.type !== "stbl") return;
            eachBox(moovBytes, n.content, n.end, (s) => {
              if (s.type === "stts" || s.type === "ctts" || s.type === "stss" ||
                  s.type === "stsc" || s.type === "stsz" || s.type === "stco" ||
                  s.type === "co64" || s.type === "stz2") {
                out[s.type] = s;
              }
            });
          });
        });
      }
    });
    return out;
  }

  function parseStandardTrackTables(moovBytes, trakBox, def, movieTimescale) {
    const dv = viewOf(moovBytes);
    const boxes = findStblBoxes(moovBytes, trakBox);
    if (!boxes.stsz) throw new Error("MP4 track " + def.id + " has no sample size table (stsz)");
    if (boxes.stz2) throw new Error("MP4 track " + def.id + " uses an unsupported compact sample size table (stz2)");
    const sizes = parseStszBox(moovBytes, dv, boxes.stsz);
    const sampleCount = sizes.length;
    if (!boxes.stts) throw new Error("MP4 track " + def.id + " has no sample time table (stts)");
    const durations = parseSttsBox(moovBytes, dv, boxes.stts, sampleCount);
    let cts = null;
    if (boxes.ctts) cts = parseCttsBox(moovBytes, dv, boxes.ctts, sampleCount);
    let syncSamples = null;
    if (def.handler === "vide") {
      syncSamples = boxes.stss ? parseStssBox(moovBytes, dv, boxes.stss, sampleCount) : null;
    }
    if (!boxes.stsc) throw new Error("MP4 track " + def.id + " has no sample-to-chunk table (stsc)");
    const stsc = parseStscBox(moovBytes, dv, boxes.stsc);
    const offsetBox = boxes.stco || boxes.co64;
    if (!offsetBox && sampleCount > 0) throw new Error("MP4 track " + def.id + " has no chunk offset table (stco/co64)");
    const offsets = offsetBox ? parseChunkOffsetsBox(moovBytes, dv, offsetBox, offsetBox.type) : [];
    const chunks = [];
    let sampleIndex = 0;
    let stscIndex = 0;
    for (let ci = 0; ci < offsets.length; ci++) {
      const chunkNo = ci + 1;
      while (stscIndex + 1 < stsc.length && stsc[stscIndex + 1].firstChunk <= chunkNo) stscIndex++;
      const entry = stsc[stscIndex];
      if (!entry || entry.firstChunk > chunkNo) {
        throw new Error("MP4 sample-to-chunk table does not cover chunk " + chunkNo);
      }
      if (!(entry.samplesPerChunk > 0)) {
        throw new Error("MP4 chunk " + chunkNo + " has zero samples");
      }
      let byteLength = 0;
      for (let k = 0; k < entry.samplesPerChunk; k++) {
        if (sampleIndex >= sampleCount) {
          throw new Error("MP4 chunk table lists more samples than the sample size table");
        }
        byteLength += sizes[sampleIndex++];
      }
      chunks.push({
        offset: offsets[ci],
        byteLength,
        sampleCount: entry.samplesPerChunk,
        sdi: entry.sdi || 1,
      });
    }
    if (sampleIndex !== sampleCount) {
      throw new Error("MP4 chunk table covers " + sampleIndex + " of " + sampleCount + " samples");
    }
    let decodeDurationTicks = 0;
    for (let i = 0; i < durations.length; i++) decodeDurationTicks += durations[i];
    let editEntries = null;
    if (boxes.elst) {
      const parsed = parseElstBox(moovBytes, dv, boxes.elst);
      if (parsed.length) editEntries = parsed;
    }
    if (!editEntries) {
      editEntries = [{
        duration: Math.round((decodeDurationTicks * movieTimescale) / def.timescale),
        mediaTime: 0,
        rateInt: 1,
        rateFrac: 0,
      }];
    }
    let movieDurationTicks = 0;
    for (const e of editEntries) movieDurationTicks += e.duration;
    return {
      def,
      sizes,
      durations,
      cts,
      syncSamples,
      chunks,
      editEntries,
      decodeDurationTicks,
      movieDurationTicks,
    };
  }

  function parseStandardMp4(bytes) {
    const dv = viewOf(bytes);
    let pos = 0;
    let moovPos = -1;
    let moovEnd = -1;
    let fragmented = false;
    const mdats = [];
    while (pos + 8 <= bytes.length) {
      const h = readBoxHeader(bytes, dv, pos, bytes.length);
      if (h.type === "moov") {
        if (moovPos >= 0) throw new Error("MP4 file has more than one moov box");
        moovPos = pos;
        moovEnd = h.end;
      } else if (h.type === "moof") {
        fragmented = true;
      } else if (h.type === "mdat") {
        mdats.push({ start: h.content, end: h.end });
      }
      pos = h.end;
    }
    if (pos !== bytes.length) throw new Error("Trailing bytes after MP4 boxes");
    if (fragmented) return { fragmented: true };
    if (moovPos < 0) throw new Error("MP4 file has no moov box");
    const moovBytes = bytes.subarray(moovPos, moovEnd);
    const init = parseMoov(moovBytes);
    const trakBoxes = [];
    eachBox(moovBytes, 8, moovBytes.length, (b) => {
      if (b.type === "trak") trakBoxes.push(b);
    });
    if (trakBoxes.length !== init.tracks.length) {
      throw new Error("MP4 track layout could not be read");
    }
    const tracks = new Map();
    for (let i = 0; i < trakBoxes.length; i++) {
      const def = init.tracks[i];
      if (def.handler !== "vide" && def.handler !== "soun") continue;
      const info = parseStandardTrackTables(moovBytes, trakBoxes[i], def, init.movieTimescale);
      if (info.chunks.length) {
        // Every chunk's bytes must lie inside an mdat box of this file.
        let totalBytes = 0;
        for (const ch of info.chunks) {
          const start = ch.offset;
          const end = start + ch.byteLength;
          if (ch.byteLength > 0 && !mdats.some((m) => start >= m.start && end <= m.end)) {
            throw new Error("MP4 track " + def.id + " has sample data outside the media data box");
          }
          totalBytes += ch.byteLength;
        }
        info.payloadBytes = totalBytes;
      } else {
        info.payloadBytes = 0;
      }
      tracks.set(def.id, info);
    }
    return { fragmented: false, init, tracks };
  }

  function filterAvTracks(init) {
    const tracks = init.tracks.filter((t) => t.handler === "vide" || t.handler === "soun");
    const trackMap = new Map();
    for (const t of tracks) trackMap.set(t.id, t);
    return { ...init, tracks, trackMap };
  }

  function buildEdtsEntries(entries) {
    if (!entries || !entries.length) return null;
    const needsV1 = entries.some((e) =>
      e.duration > 0xfffffffe ||
      (e.mediaTime !== -1 && (e.mediaTime > 0x7fffffff || e.mediaTime < -1))
    );
    const version = needsV1 ? 1 : 0;
    const w = new Writer(8 + entries.length * (version ? 20 : 12));
    w.u32((version << 24) >>> 0);
    w.u32(entries.length);
    for (const e of entries) {
      const mediaTime = e.mediaTime < 0 ? -1 : e.mediaTime;
      const rateInt = e.rateInt != null ? e.rateInt : 1;
      const rateFrac = e.rateFrac || 0;
      if (version === 1) {
        w.u64(e.duration);
        if (mediaTime < 0) w.u64(0xffffffffffffffffn);
        else w.u64(mediaTime);
        w.u16(rateInt);
        w.u16(rateFrac);
      } else {
        w.u32(e.duration);
        w.i32(mediaTime);
        w.i16(rateInt);
        w.i16(rateFrac);
      }
    }
    return box("edts", box("elst", w.toU8()));
  }

  /**
   * Inspect a direct MP4 file without modifying it.
   * Returns { fragmented: true } for fragmented MP4, or metadata shaped like
   * the remux result's stats for a standard MP4.
   */
  function inspectMp4(input) {
    const bytes = toUint8(input);
    const parsed = parseStandardMp4(bytes);
    if (parsed.fragmented) return { fragmented: true };
    const init = filterAvTracks(parsed.init);
    const tracks = [];
    let totalChunks = 0;
    let firstVideoSize = null;
    for (const def of init.tracks) {
      const info = parsed.tracks.get(def.id);
      if (!info) continue;
      const isVideo = def.handler === "vide";
      const width = def.width ? def.width / 65536 : 0;
      const height = def.height ? def.height / 65536 : 0;
      if (isVideo && !firstVideoSize && height > 0) firstVideoSize = { width, height };
      tracks.push({
        id: def.id,
        handler: def.handler,
        timescale: def.timescale,
        sampleCount: info.sizes.length,
        chunkCount: info.chunks.length,
        fragmentCount: info.chunks.length,
        emptyFragmentCount: 0,
        syncSampleCount: isVideo
          ? (info.syncSamples ? info.syncSamples.length : info.sizes.length)
          : 0,
        nonSyncSampleCount: 0,
        payloadBytes: info.payloadBytes || 0,
        mediaDurationTicks: info.decodeDurationTicks,
        duration: init.movieTimescale > 0 ? info.movieDurationTicks / init.movieTimescale : 0,
        mediaDuration: def.timescale > 0 ? info.decodeDurationTicks / def.timescale : 0,
        startDelayTicks: 0,
        startDelay: 0,
        tfdtBackwards: 0,
        width,
        height,
      });
      totalChunks += info.chunks.length;
    }
    const hasAudio = tracks.some((t) => t.handler === "soun" && t.sampleCount > 0);
    const hasVideo = tracks.some((t) => t.handler === "vide" && t.sampleCount > 0);
    return {
      fragmented: false,
      tracks,
      hasAudio,
      hasVideo,
      movieTimescale: init.movieTimescale,
      movieDuration: init.movieTimescale > 0 ? Math.max(0, ...tracks.map((t) => t.duration)) : 0,
      outputSize: bytes.length,
      chunkCount: totalChunks,
      trafCount: totalChunks,
      moofCount: 0,
      emptyFragments: 0,
      tfdtBackwards: 0,
      sectionCount: 1,
      standard: true,
      videoWidth: firstVideoSize ? firstVideoSize.width : 0,
      videoHeight: firstVideoSize ? firstVideoSize.height : 0,
    };
  }

  /**
   * Losslessly concatenate several standard (non-fragmented) MP4 recordings
   * into one standard MP4. Every part must share the same codec configuration
   * and movie timescale; each part's samples, ctts offsets and edit list are
   * preserved, with media times shifted by the cumulative decode time.
   */
  function remuxStandard(inputMp4s) {
    const partsBytes = [];
    for (const p of inputMp4s || []) {
      const b = toUint8(p);
      if (b.length) partsBytes.push(b);
    }
    if (!partsBytes.length) throw new Error("No MP4 data to merge");
    const parsedParts = [];
    for (const bytes of partsBytes) {
      const parsed = parseStandardMp4(bytes);
      if (parsed.fragmented) {
        throw new Error("This recording part is a fragmented MP4, not a standard MP4");
      }
      parsedParts.push(parsed);
    }
    const firstInit = filterAvTracks(parsedParts[0].init);
    if (!firstInit.tracks.length) throw new Error("The MP4 files have no audio or video tracks");
    for (let i = 1; i < parsedParts.length; i++) {
      const nextInit = filterAvTracks(parsedParts[i].init);
      assertCompatibleInit(firstInit, nextInit);
    }
    const movieTimescale = firstInit.movieTimescale;
    const ctx = {
      chunks: [],
      totalPayload: 0,
      sectionCount: parsedParts.length,
      trackStates: new Map(),
    };
    for (const def of firstInit.tracks) {
      ctx.trackStates.set(def.id, {
        def,
        id: def.id,
        handler: def.handler,
        timescale: def.timescale,
        sampleCount: 0,
        fragmentCount: 0,
        emptyFragments: 0,
        payloadBytes: 0,
        firstTfdt: null,
        lastTfdt: null,
        tfdtBackwards: 0,
        nonSyncSamples: 0,
        nextDtsTicks: 0,
        decodeDurationTicks: 0,
        minPtsTicks: null,
        durations: new NumList(Uint32Array, 4096),
        sizes: new NumList(Uint32Array, 4096),
        cts: null,
        syncSamples: new NumList(Uint32Array, 256),
        chunks: [],
        editEntries: [],
        editMovieDuration: 0,
      });
    }
    const partStarts = [];
    let partStart = 0;
    for (let pi = 0; pi < parsedParts.length; pi++) {
      const part = parsedParts[pi];
      partStarts.push(partStart);
      for (const def of firstInit.tracks) {
        const info = part.tracks.get(def.id);
        if (!info) throw new Error("An MP4 part is missing track " + def.id);
        const st = ctx.trackStates.get(def.id);
        const decodeBefore = st.nextDtsTicks;
        const sampleBase = st.sampleCount;
        const count = info.sizes.length;
        // Append per-sample duration / size / composition offset.
        for (let i = 0; i < count; i++) {
          const dur = info.durations[i];
          if (!(dur > 0)) throw new Error("MP4 sample has an invalid duration (track " + def.id + ")");
          st.durations.push(dur);
          st.sizes.push(info.sizes[i]);
        }
        if (info.cts) {
          if (st.cts === null) {
            st.cts = new NumList(Int32Array, sampleBase + count);
            if (sampleBase > 0) st.cts.padZeros(sampleBase);
          }
          for (let i = 0; i < count; i++) st.cts.push(info.cts[i]);
        } else if (st.cts !== null) {
          st.cts.padZeros(count);
        }
        if (def.handler === "vide") {
          if (info.syncSamples) {
            for (let i = 0; i < info.syncSamples.length; i++) {
              st.syncSamples.push(info.syncSamples[i] + sampleBase);
            }
            st.nonSyncSamples += Math.max(0, count - info.syncSamples.length);
          } else {
            for (let i = 1; i <= count; i++) st.syncSamples.push(sampleBase + i);
          }
        }
        // Preserve the part's edit list, shifting its media times onto the
        // cumulative decode timeline so part starts/trims stay faithful.
        const entries = info.editEntries && info.editEntries.length
          ? info.editEntries
          : [];
        for (const e of entries) {
          if (!(e.duration > 0)) continue;
          const shifted = {
            duration: e.duration,
            mediaTime: e.mediaTime < 0 ? -1 : e.mediaTime + decodeBefore,
            rateInt: e.rateInt != null ? e.rateInt : 1,
            rateFrac: e.rateFrac || 0,
          };
          st.editEntries.push(shifted);
          st.editMovieDuration += shifted.duration;
        }
        st.nextDtsTicks += info.decodeDurationTicks;
        st.decodeDurationTicks += info.decodeDurationTicks;
        st.sampleCount += count;
        st.fragmentCount += 1;
        st.payloadBytes += info.payloadBytes || 0;
        // info.chunks offsets are relative to the part file; ranges use the
        // virtual concatenation coordinate space shared with the output code.
        for (const ch of info.chunks) {
          if (!(ch.byteLength > 0)) continue;
          const chunk = {
            track: st,
            sampleCount: ch.sampleCount,
            totalBytes: ch.byteLength,
            ranges: [{ start: partStart + ch.offset, end: partStart + ch.offset + ch.byteLength }],
            sdi: ch.sdi,
            outputOffset: 0,
          };
          st.chunks.push(chunk);
          ctx.chunks.push(chunk);
          ctx.totalPayload += ch.byteLength;
        }
      }
      partStart += partsBytes[pi].length;
    }
    // Keep the output mdat in source physical order so audio/video chunks stay
    // interleaved the same way they were in each part (better seeking).
    ctx.chunks.sort((a, b) => a.ranges[0].start - b.ranges[0].start);

    let movieDurationTicks = 0;
    let maxTrackId = 0;
    const prepared = [];
    for (const st of ctx.trackStates.values()) {
      maxTrackId = Math.max(maxTrackId, st.id);
      const mediaTicks = st.durations.data.subarray(0, st.durations.length);
      let mediaDurationTicks = 0;
      for (let i = 0; i < mediaTicks.length; i++) mediaDurationTicks += mediaTicks[i];
      const sizes = st.sizes.data.subarray(0, st.sizes.length);
      const syncSamples = st.syncSamples.data.subarray(0, st.syncSamples.length);
      const cts = st.cts ? st.cts.data.subarray(0, st.cts.length) : null;
      if (!(st.editMovieDuration > 0)) {
        st.editMovieDuration = Math.round((mediaDurationTicks * movieTimescale) / st.def.timescale);
        st.editEntries = [{ duration: st.editMovieDuration, mediaTime: 0, rateInt: 1, rateFrac: 0 }];
      }
      movieDurationTicks = Math.max(movieDurationTicks, st.editMovieDuration);
      st.mediaDurationTicks = mediaDurationTicks;
      st.mediaDurationSeconds = mediaDurationTicks / st.def.timescale;
      st.reportDurationSeconds = movieTimescale > 0 ? st.editMovieDuration / movieTimescale : 0;
      prepared.push({
        state: st,
        movieDurationTicks: st.editMovieDuration,
        preparedBoxes: {
          tkhd: buildTkhd(st.def, movieTimescale, st.editMovieDuration),
          mdhd: buildMdhd(st.def, mediaDurationTicks),
          edts: buildEdtsEntries(st.editEntries),
          hdlr: st.def.hdlrBox,
          mediaHeader: st.def.mediaHeader,
          dinf: st.def.dinf,
          stsd: st.def.stsd,
          stts: buildStts(mediaTicks),
          ctts: buildCtts(cts),
          stss: buildStss(syncSamples, st.sampleCount),
          stsc: buildStsc(st.chunks),
          stsz: buildStsz(sizes),
        },
      });
    }
    if (!(movieDurationTicks > 0)) throw new Error("Repacked MP4 would have zero duration");
    return finishStandardRemux(firstInit, ctx, prepared, movieDurationTicks, partsBytes, partStarts);
  }

  function finishStandardRemux(init, ctx, prepared, movieDurationTicks, parts, partStarts) {
    const ftyp = buildFtyp();
    const mdatHeaderSize = ctx.totalPayload + 8 > MAX_BOX_SIZE ? 16 : 8;
    const movieTimescale = init.movieTimescale;
    let maxTrackId = 0;
    for (const item of prepared) maxTrackId = Math.max(maxTrackId, item.state.id);

    function buildMoov(useCo64, withOffsets) {
      const children = [buildMvhd(init, movieDurationTicks, maxTrackId + 1)];
      for (const item of prepared) {
        const p = item.preparedBoxes;
        const st = item.state;
        const offsets = withOffsets ? st.chunks.map((c) => c.outputOffset) : st.chunks.map(() => 0);
        const stco = buildChunkOffsetsBox(offsets, useCo64);
        const stbl = box("stbl", concatBytes([
          p.stsd,
          p.stts,
          p.ctts || new Uint8Array(0),
          p.stss || new Uint8Array(0),
          p.stsc,
          p.stsz,
          stco,
        ]));
        const minf = box("minf", concatBytes([p.mediaHeader, p.dinf, stbl]));
        const mdia = box("mdia", concatBytes([p.mdhd, p.hdlr, minf]));
        const trakChildren = [p.tkhd];
        if (p.edts) trakChildren.push(p.edts);
        trakChildren.push(mdia);
        children.push(box("trak", concatBytes(trakChildren)));
      }
      return box("moov", concatBytes(children));
    }

    let useCo64 = ctx.totalPayload + 8 > MAX_BOX_SIZE;
    let moovSize = 0;
    for (let iter = 0; iter < 4; iter++) {
      const probeMoov = buildMoov(useCo64, false);
      moovSize = probeMoov.length;
      const dataStart = ftyp.length + moovSize + mdatHeaderSize;
      let cursor = dataStart;
      let needsCo64 = ctx.totalPayload + 8 > MAX_BOX_SIZE;
      for (const chunk of ctx.chunks) {
        chunk.outputOffset = cursor;
        if (cursor > MAX_BOX_SIZE) needsCo64 = true;
        cursor += chunk.totalBytes;
      }
      if (cursor !== dataStart + ctx.totalPayload) {
        throw new Error("Internal MP4 layout error (payload size mismatch)");
      }
      if (needsCo64 && !useCo64) {
        useCo64 = true;
        continue;
      }
      break;
    }

    let finalMoov = null;
    for (let iter = 0; iter < 4; iter++) {
      const dataStart = ftyp.length + moovSize + mdatHeaderSize;
      let cursor = dataStart;
      for (const chunk of ctx.chunks) {
        chunk.outputOffset = cursor;
        cursor += chunk.totalBytes;
      }
      const moov = buildMoov(useCo64, true);
      if (cursor !== dataStart + ctx.totalPayload) {
        throw new Error("Internal MP4 layout error (offset mismatch)");
      }
      if (moov.length === moovSize) {
        finalMoov = moov;
        break;
      }
      moovSize = moov.length;
    }
    if (!finalMoov) throw new Error("Internal MP4 layout error (moov size did not converge)");

    const mdatHeaderWriter = new Writer(mdatHeaderSize);
    if (mdatHeaderSize === 16) {
      mdatHeaderWriter.u32(1);
      mdatHeaderWriter.ascii("mdat");
      mdatHeaderWriter.u64(ctx.totalPayload + 16);
    } else {
      mdatHeaderWriter.u32(ctx.totalPayload + 8);
      mdatHeaderWriter.ascii("mdat");
    }
    const mdatHeader = mdatHeaderWriter.toU8();

    function findPart(absPos) {
      let lo = 0;
      let hi = parts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const start = partStarts[mid];
        const end = start + parts[mid].length;
        if (absPos < start) hi = mid - 1;
        else if (absPos >= end) lo = mid + 1;
        else return mid;
      }
      return -1;
    }

    const outputParts = [ftyp, finalMoov, mdatHeader];
    let emittedPayload = 0;
    for (const chunk of ctx.chunks) {
      for (const r of chunk.ranges) {
        let pos = r.start;
        while (pos < r.end) {
          const pi = findPart(pos);
          if (pi < 0) throw new Error("Internal MP4 layout error (sample data range not found)");
          const local = pos - partStarts[pi];
          const take = Math.min(r.end, partStarts[pi] + parts[pi].length) - pos;
          outputParts.push(parts[pi].subarray(local, local + take));
          pos += take;
          emittedPayload += take;
        }
      }
    }
    if (emittedPayload !== ctx.totalPayload) {
      throw new Error("Internal MP4 layout error (emitted payload mismatch)");
    }

    let outputSize = 0;
    for (const p of outputParts) outputSize += p.length;
    const tracks = [];
    for (const st of ctx.trackStates.values()) {
      tracks.push({
        id: st.id,
        handler: st.handler,
        timescale: st.def.timescale,
        sampleCount: st.sampleCount,
        chunkCount: st.chunks.length,
        fragmentCount: st.fragmentCount,
        emptyFragmentCount: 0,
        syncSampleCount: st.syncSamples.length,
        nonSyncSampleCount: st.nonSyncSamples,
        payloadBytes: st.payloadBytes,
        mediaDurationTicks: st.mediaDurationTicks || st.decodeDurationTicks || 0,
        duration: st.reportDurationSeconds != null ? st.reportDurationSeconds : st.mediaDurationSeconds,
        mediaDuration: st.mediaDurationSeconds,
        startDelayTicks: 0,
        startDelay: 0,
        tfdtBackwards: 0,
        width: st.def.width ? st.def.width / 65536 : 0,
        height: st.def.height ? st.def.height / 65536 : 0,
      });
    }
    const hasAudio = tracks.some((t) => t.handler === "soun" && t.sampleCount > 0);
    const hasVideo = tracks.some((t) => t.handler === "vide" && t.sampleCount > 0);
    return {
      parts: outputParts,
      tracks,
      hasAudio,
      hasVideo,
      movieTimescale,
      movieDuration: movieDurationTicks / movieTimescale,
      outputSize,
      totalPayload: ctx.totalPayload,
      moofCount: 0,
      trafCount: ctx.chunks.length,
      sectionCount: ctx.sectionCount,
      chunkCount: ctx.chunks.length,
      emptyFragments: 0,
      tfdtBackwards: 0,
      useCo64,
      standard: true,
    };
  }

  // -------------------------------------------------------------------------
  // Standard MP4 (moov) builders
  // -------------------------------------------------------------------------
  const IDENTITY_MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

  function buildFtyp() {
    const w = new Writer(28);
    w.ascii("isom");
    w.u32(0x00000200);
    w.ascii("isom");
    w.ascii("iso2");
    w.ascii("avc1");
    w.ascii("mp41");
    return box("ftyp", w.toU8());
  }

  function buildMvhd(init, movieDurationTicks, nextTrackId) {
    const version = movieDurationTicks > 0xfffffffe ? 1 : 0;
    const w = new Writer(version ? 112 : 100);
    w.u32((version << 24) >>> 0);
    if (version === 1) {
      w.u64(init.movieCreation || 0);
      w.u64(init.movieModification || 0);
      w.u32(init.movieTimescale);
      w.u64(movieDurationTicks);
    } else {
      w.u32(init.movieCreation || 0);
      w.u32(init.movieModification || 0);
      w.u32(init.movieTimescale);
      w.u32(movieDurationTicks);
    }
    w.u32(0x00010000); // rate 1.0
    w.u16(0x0100); // volume 1.0
    w.u16(0); // reserved
    w.u32(0); w.u32(0); // reserved
    for (const v of IDENTITY_MATRIX) w.u32(v);
    for (let i = 0; i < 6; i++) w.u32(0); // pre_defined
    w.u32(nextTrackId);
    return box("mvhd", w.toU8());
  }

  function buildTkhd(track, movieTimescale, trackMovieDurationTicks) {
    const version = trackMovieDurationTicks > 0xfffffffe ? 1 : 0;
    const w = new Writer(version ? 96 : 84);
    w.u32(((version << 24) | ((track.tkhdFlags | 3) & 0xffffff)) >>> 0);
    if (version === 1) {
      w.u64(track.tkhdCreation || 0);
      w.u64(track.tkhdModification || 0);
      w.u32(track.id);
      w.u32(0); // reserved
      w.u64(trackMovieDurationTicks);
    } else {
      w.u32(track.tkhdCreation || 0);
      w.u32(track.tkhdModification || 0);
      w.u32(track.id);
      w.u32(0); // reserved
      w.u32(trackMovieDurationTicks);
    }
    w.u32(0); w.u32(0); // reserved[2]
    w.i16(track.layer || 0);
    w.i16(track.alternateGroup || 0);
    w.i16(track.volume || 0);
    w.i16(0); // reserved
    const matrix = track.matrix && track.matrix.length === 9 ? track.matrix : IDENTITY_MATRIX;
    for (const v of matrix) w.u32(v);
    w.u32(track.width || 0);
    w.u32(track.height || 0);
    return box("tkhd", w.toU8());
  }

  function buildMdhd(track, mediaDurationTicks) {
    const version = mediaDurationTicks > 0xfffffffe ? 1 : 0;
    const w = new Writer(version ? 36 : 24);
    w.u32((version << 24) >>> 0);
    if (version === 1) {
      w.u64(track.mdhdCreation || 0);
      w.u64(track.mdhdModification || 0);
      w.u32(track.timescale);
      w.u64(mediaDurationTicks);
    } else {
      w.u32(track.mdhdCreation || 0);
      w.u32(track.mdhdModification || 0);
      w.u32(track.timescale);
      w.u32(mediaDurationTicks);
    }
    w.u16(track.language || 0x55c4);
    w.u16(0); // pre_defined
    return box("mdhd", w.toU8());
  }

  function buildEdts(delayMovieTicks, mediaMovieTicks, mediaStartTicks) {
    const entries = [];
    if (delayMovieTicks > 0) entries.push({ duration: delayMovieTicks, mediaTime: -1 });
    entries.push({ duration: mediaMovieTicks, mediaTime: mediaStartTicks || 0 });
    const mediaTime = mediaStartTicks || 0;
    const version = delayMovieTicks > 0xfffffffe || mediaMovieTicks > 0xfffffffe ||
      mediaTime > 0x7fffffff || mediaTime < -1 ? 1 : 0;
    const w = new Writer(8 + entries.length * (version ? 20 : 12));
    w.u32((version << 24) >>> 0);
    w.u32(entries.length);
    for (const e of entries) {
      if (version === 1) {
        w.u64(e.duration);
        if (e.mediaTime < 0) w.u64(-1); else w.u64(e.mediaTime);
        w.u16(1); // media_rate_integer
        w.u16(0); // media_rate_fraction
      } else {
        w.u32(e.duration);
        w.i32(e.mediaTime);
        w.i16(1);
        w.i16(0);
      }
    }
    return box("edts", box("elst", w.toU8()));
  }

  function runLength(values) {
    const counts = [];
    const vals = [];
    const n = values.length;
    let i = 0;
    while (i < n) {
      const v = values[i];
      let j = i + 1;
      while (j < n && values[j] === v) j++;
      counts.push(j - i);
      vals.push(v);
      i = j;
    }
    return { counts, vals };
  }

  function buildStts(durations) {
    const runs = runLength(durations);
    const w = new Writer(8 + runs.counts.length * 8);
    w.u32(0); // version + flags
    w.u32(runs.counts.length);
    for (let i = 0; i < runs.counts.length; i++) {
      w.u32(runs.counts[i]);
      w.u32(runs.vals[i]);
    }
    return box("stts", w.toU8());
  }

  function buildCtts(cts) {
    if (!cts || !cts.length) return null;
    let any = false;
    let negative = false;
    for (let i = 0; i < cts.length; i++) {
      if (cts[i] !== 0) any = true;
      if (cts[i] < 0) negative = true;
    }
    if (!any) return null;
    const runs = runLength(cts);
    const version = negative ? 1 : 0;
    const w = new Writer(8 + runs.counts.length * 8);
    w.u32((version << 24) >>> 0);
    w.u32(runs.counts.length);
    for (let i = 0; i < runs.counts.length; i++) {
      w.u32(runs.counts[i]);
      if (version === 1) w.i32(runs.vals[i]); else w.u32(runs.vals[i]);
    }
    return box("ctts", w.toU8());
  }

  function buildStss(syncSamples, sampleCount) {
    if (!syncSamples.length || syncSamples.length >= sampleCount) return null;
    const w = new Writer(8 + syncSamples.length * 4);
    w.u32(0);
    w.u32(syncSamples.length);
    for (let i = 0; i < syncSamples.length; i++) w.u32(syncSamples[i]);
    return box("stss", w.toU8());
  }

  function buildStsc(chunks) {
    const firstChunk = [];
    const samplesPerChunk = [];
    const sdi = [];
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i];
      const prev = i > 0 ? chunks[i - 1] : null;
      if (!prev || prev.sampleCount !== ch.sampleCount || prev.sdi !== ch.sdi) {
        firstChunk.push(i + 1);
        samplesPerChunk.push(ch.sampleCount);
        sdi.push(ch.sdi);
      }
    }
    const w = new Writer(8 + firstChunk.length * 12);
    w.u32(0);
    w.u32(firstChunk.length);
    for (let i = 0; i < firstChunk.length; i++) {
      w.u32(firstChunk[i]);
      w.u32(samplesPerChunk[i]);
      w.u32(sdi[i]);
    }
    return box("stsc", w.toU8());
  }

  function buildStsz(sizes) {
    const w = new Writer(12 + sizes.length * 4);
    w.u32(0); // version + flags
    w.u32(0); // sample_size: 0 => per-sample table follows
    w.u32(sizes.length);
    for (let i = 0; i < sizes.length; i++) w.u32(sizes[i]);
    return box("stsz", w.toU8());
  }

  function buildChunkOffsetsBox(offsets, useCo64) {
    if (!offsets.length) offsets = [0];
    if (useCo64) {
      const w = new Writer(8 + offsets.length * 8);
      w.u32(0);
      w.u32(offsets.length);
      for (const off of offsets) w.u64(off);
      return box("co64", w.toU8());
    }
    const w = new Writer(8 + offsets.length * 4);
    w.u32(0);
    w.u32(offsets.length);
    for (const off of offsets) w.u32(off);
    return box("stco", w.toU8());
  }

  // `stsd` embeds a `btrt` (bitrate) box in each sample entry for some muxers
  // (e.g. ffmpeg). The bitrate naturally differs from part to part and has no
  // effect on decoding, so strip it before comparing sample descriptions.
  const VISUAL_SAMPLE_ENTRIES = new Set([
    "avc1", "avc2", "avc3", "avc4", "hvc1", "hev1", "vp08", "vp09", "av01",
    "mp4v", "mjpa", "mjpb", "jpeg",
  ]);
  const AUDIO_SAMPLE_ENTRIES = new Set([
    "mp4a", "Opus", "opus", "ac-3", "ec-3", "alac", "samr", "sawb", "fLaC",
    "mlpa", "dtsc", "dtse", "dtsh", "dtsl", "dtsx", "ac-4",
  ]);

  function stripBtrtFromStsd(stsd) {
    if (!stsd || stsd.length < 16) return stsd;
    const dv = viewOf(stsd);
    const entryCount = dv.getUint32(12);
    let p = 16;
    const chunks = [stsd.subarray(0, 16)];
    let changed = false;
    for (let i = 0; i < entryCount; i++) {
      if (p + 8 > stsd.length) return stsd;
      const entrySize = dv.getUint32(p);
      if (entrySize < 8 || p + entrySize > stsd.length) return stsd;
      const type = readType(stsd, p + 4);
      const entry = stsd.subarray(p, p + entrySize);
      let fixed = 8;
      if (VISUAL_SAMPLE_ENTRIES.has(type)) {
        fixed += 78;
      } else if (AUDIO_SAMPLE_ENTRIES.has(type)) {
        fixed += 28;
        if (fixed + 8 <= entrySize) {
          const version = dv.getUint16(p + 16);
          if (version === 1) fixed += 16;
          else if (version === 2) fixed += 36;
        }
      }
      if (fixed >= entrySize) {
        chunks.push(entry);
        p += entrySize;
        continue;
      }
      const childParts = [entry.subarray(0, fixed)];
      let cpos = fixed;
      let removed = false;
      let ok = true;
      while (cpos + 8 <= entrySize) {
        const csize = dv.getUint32(p + cpos);
        if (csize < 8 || cpos + csize > entrySize) { ok = false; break; }
        const ctype = readType(stsd, p + cpos + 4);
        if (ctype === "btrt") removed = true;
        else childParts.push(entry.subarray(cpos, cpos + csize));
        cpos += csize;
      }
      if (!ok || cpos !== entrySize || !removed) {
        chunks.push(entry);
        p += entrySize;
        continue;
      }
      const body = concatBytes(childParts.slice(1));
      const rebuilt = new Uint8Array(fixed + body.length);
      rebuilt.set(childParts[0], 0);
      rebuilt.set(body, fixed);
      viewOf(rebuilt).setUint32(0, rebuilt.length);
      rebuilt.set(typeBytes(type), 4);
      chunks.push(rebuilt);
      changed = true;
      p += entrySize;
    }
    if (!changed) return stsd;
    const out = concatBytes(chunks);
    viewOf(out).setUint32(0, out.length);
    return out;
  }

  // Each independent recording part has its own init segment. To merge parts
  // losslessly, every part must use the same codec configuration (same track
  // IDs, handlers, timescales and sample descriptions) as the first part.
  function assertCompatibleInit(firstInit, nextInit) {
    const describe = (init) => init.tracks
      .map((t) => `${t.id}:${t.handler}:${t.timescale}`)
      .join(",");
    if (firstInit.tracks.length !== nextInit.tracks.length) {
      throw new Error(
        "The recording parts have different track layouts and cannot be merged losslessly " +
        `(${describe(firstInit)} vs ${describe(nextInit)})`
      );
    }
    for (const first of firstInit.tracks) {
      const next = nextInit.trackMap.get(first.id);
      if (!next) {
        throw new Error("The recording parts have different track layouts and cannot be merged losslessly");
      }
      if (first.handler !== next.handler || first.timescale !== next.timescale ||
          first.width !== next.width || first.height !== next.height ||
          !bytesEqual(stripBtrtFromStsd(first.stsd), stripBtrtFromStsd(next.stsd))) {
        throw new Error(
          `The recording parts use different ${first.handler === "vide" ? "video" : "audio"} ` +
          "encodings and cannot be merged losslessly"
        );
      }
    }
    if (firstInit.movieTimescale !== nextInit.movieTimescale) {
      throw new Error("The recording parts use different movie timescales and cannot be merged losslessly");
    }
  }

  // -------------------------------------------------------------------------
  // Main remux
  // -------------------------------------------------------------------------
  function remux(inputParts, options) {
    options = options || {};
    const parts = [];
    for (const p of inputParts || []) {
      const b = toUint8(p);
      if (b.length) parts.push(b);
    }
    if (!parts.length) throw new Error("No MP4 data to repack");

    const partStarts = [];
    let totalSource = 0;
    for (const p of parts) {
      partStarts.push(totalSource);
      totalSource += p.length;
    }

    let init = null;
    let sawMoov = false;
    const ctx = {
      chunks: [],
      totalPayload: 0,
      moofCount: 0,
      trafCount: 0,
      sectionCount: 0,
      trackStates: new Map(),
    };

    // Walk all top-level boxes of every part. Parts are in the same order as
    // they would appear in the original fragmented file, so absolute offsets
    // across the virtual concatenation are stable.
    for (let pi = 0; pi < parts.length; pi++) {
      const bytes = parts[pi];
      const partStart = partStarts[pi];
      const dv = viewOf(bytes);
      let pos = 0;
      while (pos + 8 <= bytes.length) {
        const h = readBoxHeader(bytes, dv, pos, bytes.length);
        if (h.type === "moov") {
          const parsedInit = parseMoov(bytes.subarray(pos, h.end));
          if (!sawMoov) {
            init = parsedInit;
            sawMoov = true;
            ctx.sectionCount = 1;
            for (const track of init.tracks) {
              ctx.trackStates.set(track.id, {
                def: track,
                id: track.id,
                handler: track.handler,
                sampleCount: 0,
                fragmentCount: 0,
                emptyFragments: 0,
                payloadBytes: 0,
                firstTfdt: null,
                lastTfdt: null,
                tfdtBackwards: 0,
                nonSyncSamples: 0,
                nextDtsTicks: 0,
                minPtsTicks: null,
                durations: new NumList(Uint32Array, 4096),
                sizes: new NumList(Uint32Array, 4096),
                cts: null,
                syncSamples: new NumList(Uint32Array, 256),
                chunks: [],
              });
            }
          } else {
            // A later part starts a new independent timeline: validate that
            // its codec configuration matches and let its tfdt restart.
            assertCompatibleInit(init, parsedInit);
            for (const st of ctx.trackStates.values()) st.lastTfdt = null;
            ctx.sectionCount++;
          }
        } else if (h.type === "moof") {
          if (!init) throw new Error("MP4 fragment appears before the init segment");
          handleMoof(
            bytes.subarray(pos, h.end),
            partStart + pos,
            partStart,
            totalSource,
            init,
            ctx
          );
        }
        pos = h.end;
      }
      if (pos !== bytes.length) {
        for (let i = pos; i < bytes.length; i++) {
          if (bytes[i] !== 0) throw new Error("Trailing bytes after MP4 boxes in a segment");
        }
      }
    }

    if (!init) throw new Error("No moov init segment found in the downloaded stream");
    if (!ctx.chunks.length) throw new Error("No media fragments found in the downloaded stream");

    // Per-track computed values and tables.
    const movieTimescale = init.movieTimescale;
    let movieDurationTicks = 0;
    let maxTrackId = 0;

    // Normalize the movie timeline so the earliest track starts at 0, while
    // preserving the start offset of every other track with an edit list.
    // (On the Scaler TS stream: audio starts at 45.33 ms, video at 66.67 ms;
    // the output starts audio at 0 and gives video a 21.33 ms empty edit,
    // exactly like ffmpeg's lossless remux.)
    let earliestStartSec = Infinity;
    for (const st of ctx.trackStates.values()) {
      st.mediaStartPtsTicks = st.minPtsTicks === null ? 0 : st.minPtsTicks;
      st.originalStartSec = (((st.firstTfdt || 0) + st.mediaStartPtsTicks) / st.def.timescale);
      if (st.originalStartSec < earliestStartSec) earliestStartSec = st.originalStartSec;
    }
    if (!Number.isFinite(earliestStartSec)) earliestStartSec = 0;

    const prepared = [];
    for (const st of ctx.trackStates.values()) {
      maxTrackId = Math.max(maxTrackId, st.id);
      const mediaTicks = st.durations.data.subarray(0, st.durations.length);
      let mediaDurationTicks = 0;
      for (let i = 0; i < mediaTicks.length; i++) mediaDurationTicks += mediaTicks[i];
      const delaySec = Math.max(0, st.originalStartSec - earliestStartSec);
      const mediaMovieTicks = Math.round((mediaDurationTicks * movieTimescale) / st.def.timescale);
      const delayMovieTicks = Math.round(delaySec * movieTimescale);
      const trackMovieTicks = delayMovieTicks + mediaMovieTicks;
      movieDurationTicks = Math.max(movieDurationTicks, trackMovieTicks);

      const cts = st.cts ? st.cts.data.subarray(0, st.cts.length) : null;
      const sizes = st.sizes.data.subarray(0, st.sizes.length);
      const syncSamples = st.syncSamples.data.subarray(0, st.syncSamples.length);

      st.mediaDurationTicks = mediaDurationTicks;
      st.delayTicks = Math.round(delaySec * st.def.timescale);
      st.mediaDurationSeconds = mediaDurationTicks / st.def.timescale;
      st.delaySeconds = delaySec;

      prepared.push({
        state: st,
        preparedBoxes: {
          tkhd: buildTkhd(st.def, movieTimescale, trackMovieTicks),
          mdhd: buildMdhd(st.def, mediaDurationTicks),
          edts: buildEdts(delayMovieTicks, mediaMovieTicks, st.mediaStartPtsTicks),
          hdlr: st.def.hdlrBox,
          mediaHeader: st.def.mediaHeader,
          dinf: st.def.dinf,
          stsd: st.def.stsd,
          stts: buildStts(mediaTicks),
          ctts: buildCtts(cts),
          stss: buildStss(syncSamples, st.sampleCount),
          stsc: buildStsc(st.chunks),
          stsz: buildStsz(sizes),
        },
      });
    }

    if (!(movieDurationTicks > 0)) throw new Error("Repacked MP4 would have zero duration");

    const ftyp = buildFtyp();
    const mdatHeaderSize = ctx.totalPayload + 8 > MAX_BOX_SIZE ? 16 : 8;

    function buildMoov(useCo64, withOffsets) {
      const children = [buildMvhd(init, movieDurationTicks, maxTrackId + 1)];
      for (const item of prepared) {
        const p = item.preparedBoxes;
        const st = item.state;
        const offsets = withOffsets ? st.chunks.map((c) => c.outputOffset) : st.chunks.map(() => 0);
        const stco = buildChunkOffsetsBox(offsets, useCo64);
        const stbl = box("stbl", concatBytes([
          p.stsd,
          p.stts,
          p.ctts || new Uint8Array(0),
          p.stss || new Uint8Array(0),
          p.stsc,
          p.stsz,
          stco,
        ]));
        const minf = box("minf", concatBytes([p.mediaHeader, p.dinf, stbl]));
        const mdia = box("mdia", concatBytes([p.mdhd, p.hdlr, minf]));
        const trakChildren = [p.tkhd];
        if (p.edts) trakChildren.push(p.edts);
        trakChildren.push(mdia);
        children.push(box("trak", concatBytes(trakChildren)));
      }
      return box("moov", concatBytes(children));
    }

    // Choose stco vs co64. A co64 entry is 4 bytes wider than an stco entry,
    // so if the switch is needed the moov size (and therefore every chunk
    // offset) is recomputed with the wider table.
    let useCo64 = ctx.totalPayload + 8 > MAX_BOX_SIZE;
    let moovSize = 0;
    for (let iter = 0; iter < 4; iter++) {
      const probeMoov = buildMoov(useCo64, false);
      moovSize = probeMoov.length;
      const dataStart = ftyp.length + moovSize + mdatHeaderSize;
      let cursor = dataStart;
      let needsCo64 = ctx.totalPayload + 8 > MAX_BOX_SIZE;
      for (const chunk of ctx.chunks) {
        chunk.outputOffset = cursor;
        if (cursor > MAX_BOX_SIZE) needsCo64 = true;
        cursor += chunk.totalBytes;
      }
      if (cursor !== dataStart + ctx.totalPayload) {
        throw new Error("Internal MP4 layout error (payload size mismatch)");
      }
      if (needsCo64 && !useCo64) {
        useCo64 = true;
        continue;
      }
      break;
    }

    let finalMoov = null;
    for (let iter = 0; iter < 4; iter++) {
      const dataStart = ftyp.length + moovSize + mdatHeaderSize;
      let cursor = dataStart;
      for (const chunk of ctx.chunks) {
        chunk.outputOffset = cursor;
        cursor += chunk.totalBytes;
      }
      const moov = buildMoov(useCo64, true);
      if (cursor !== dataStart + ctx.totalPayload) {
        throw new Error("Internal MP4 layout error (offset mismatch)");
      }
      if (moov.length === moovSize) {
        finalMoov = moov;
        break;
      }
      moovSize = moov.length;
    }
    if (!finalMoov) throw new Error("Internal MP4 layout error (moov size did not converge)");

    const mdatHeaderWriter = new Writer(mdatHeaderSize);
    if (mdatHeaderSize === 16) {
      mdatHeaderWriter.u32(1);
      mdatHeaderWriter.ascii("mdat");
      mdatHeaderWriter.u64(ctx.totalPayload + 16);
    } else {
      mdatHeaderWriter.u32(ctx.totalPayload + 8);
      mdatHeaderWriter.ascii("mdat");
    }
    const mdatHeader = mdatHeaderWriter.toU8();

    // Map the source byte ranges of each chunk (in interleaved chunk order) to
    // views into the original input parts. Blob() copies these views, so the
    // media payload is never duplicated in memory during remuxing.
    function findPart(absPos) {
      let lo = 0;
      let hi = parts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const start = partStarts[mid];
        const end = start + parts[mid].length;
        if (absPos < start) hi = mid - 1;
        else if (absPos >= end) lo = mid + 1;
        else return mid;
      }
      return -1;
    }

    const outputParts = [ftyp, finalMoov, mdatHeader];
    let emittedPayload = 0;
    for (const chunk of ctx.chunks) {
      for (const r of chunk.ranges) {
        let pos = r.start;
        while (pos < r.end) {
          const pi = findPart(pos);
          if (pi < 0) throw new Error("Internal MP4 layout error (sample data range not found)");
          const local = pos - partStarts[pi];
          const take = Math.min(r.end, partStarts[pi] + parts[pi].length) - pos;
          outputParts.push(parts[pi].subarray(local, local + take));
          pos += take;
          emittedPayload += take;
        }
      }
    }
    if (emittedPayload !== ctx.totalPayload) {
      throw new Error("Internal MP4 layout error (emitted payload mismatch)");
    }

    let outputSize = 0;
    for (const p of outputParts) outputSize += p.length;

    let emptyFragments = 0;
    let tfdtBackwards = 0;
    const tracks = [];
    for (const st of ctx.trackStates.values()) {
      emptyFragments += st.emptyFragments;
      tfdtBackwards += st.tfdtBackwards;
      tracks.push({
        id: st.id,
        handler: st.handler,
        timescale: st.def.timescale,
        sampleCount: st.sampleCount,
        chunkCount: st.chunks.length,
        fragmentCount: st.fragmentCount,
        emptyFragmentCount: st.emptyFragments,
        syncSampleCount: st.syncSamples.length,
        nonSyncSampleCount: st.nonSyncSamples,
        payloadBytes: st.payloadBytes,
        mediaDurationTicks: st.mediaDurationTicks,
        duration: st.mediaDurationSeconds,
        startDelayTicks: st.delayTicks,
        startDelay: st.delaySeconds,
        tfdtBackwards: st.tfdtBackwards,
        width: st.def.width ? st.def.width / 65536 : 0,
        height: st.def.height ? st.def.height / 65536 : 0,
      });
    }

    const hasAudio = tracks.some((t) => t.handler === "soun" && t.sampleCount > 0);
    const hasVideo = tracks.some((t) => t.handler === "vide" && t.sampleCount > 0);

    return {
      parts: outputParts,
      tracks,
      hasAudio,
      hasVideo,
      movieTimescale,
      movieDuration: movieDurationTicks / movieTimescale,
      outputSize,
      totalPayload: ctx.totalPayload,
      moofCount: ctx.moofCount,
      trafCount: ctx.trafCount,
      sectionCount: ctx.sectionCount,
      chunkCount: ctx.chunks.length,
      emptyFragments,
      tfdtBackwards,
      useCo64,
    };
  }

  return {
    remux,
    inspectMp4,
    remuxStandard,
    // Exported for tests / reuse.
    buildFtyp,
    buildStts,
    buildCtts,
    buildStss,
    buildStsc,
    buildStsz,
    buildChunkOffsetsBox,
  };
});
