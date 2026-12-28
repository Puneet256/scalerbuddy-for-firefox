/*
 * Turns downloaded HLS segments into the parts of a single MP4 file.
 *
 *  - MPEG-TS segments are transmuxed to fragmented MP4 with mux.js, using one
 *    Transmuxer for the whole stream and emitting the init segment only once.
 *  - Already-fMP4 segments (with #EXT-X-MAP) are passed through together with
 *    their init segment.
 *  - After all segments are in, the init segment and movie fragments are
 *    repacked into a regular, non-fragmented MP4 (moov sample tables + one
 *    mdat) by lib/mp4-remux.js. This avoids VLC 3.0.x's fragmented-MP4 seek
 *    and audio bugs caused by mux.js emitting separate audio/video moofs.
 *
 * Exposes `MP4Assembler` in the browser and `module.exports` in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(root);
  } else {
    root.MP4Assembler = factory(root);
  }
})(typeof self !== "undefined" ? self : this, function (root) {
  "use strict";

  function toUint8(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(value || 0);
  }

  function hasAscii(bytes, str) {
    bytes = toUint8(bytes);
    const codes = [];
    for (let i = 0; i < str.length; i++) codes.push(str.charCodeAt(i));
    outer: for (let i = 0; i <= bytes.length - codes.length; i++) {
      for (let j = 0; j < codes.length; j++) {
        if (bytes[i + j] !== codes[j]) continue outer;
      }
      return true;
    }
    return false;
  }

  function looksLikeTs(bytes) {
    if (!bytes || bytes.length < 188) return false;
    if (bytes[0] === 0x47) return true;
    if (bytes.length > 188 && bytes[188] === 0x47) return true;
    return false;
  }

  function inspectMp4Init(bytes) {
    return {
      hasAudio: hasAscii(bytes, "soun"),
      hasVideo: hasAscii(bytes, "vide"),
    };
  }

  function readType(bytes, pos) {
    return String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
  }

  function writeDuration(dv, offset, wide, value) {
    if (wide) {
      dv.setBigUint64(offset, BigInt(Math.max(0, Math.round(value))));
    } else {
      dv.setUint32(offset, Math.min(0xfffffffe, Math.max(0, Math.round(value))));
    }
  }

  /**
   * Return a copy of an fMP4 init segment with mvhd/tkhd/mdhd durations set
   * from `seconds`. Boxes use version 0 or 1 layouts as emitted by mux.js.
   */
  function patchInitDuration(initBytes, seconds) {
    const src = toUint8(initBytes);
    const bytes = new Uint8Array(src); // copy, never mutate the source
    if (!Number.isFinite(seconds) || seconds <= 0 || bytes.length < 16) return bytes;

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let movieTimescale = null;

    function walk(start, end) {
      let pos = start;
      while (pos + 8 <= end) {
        let size = dv.getUint32(pos);
        const type = readType(bytes, pos + 4);
        let header = 8;
        if (size === 1) {
          if (pos + 16 > end) break;
          size = Number(dv.getBigUint64(pos + 8));
          header = 16;
        } else if (size === 0) {
          size = end - pos;
        }
        if (size < header || pos + size > end) break;
        const content = pos + header;
        const boxEnd = pos + size;

        if (type === "moov" || type === "trak" || type === "mdia") {
          walk(content, boxEnd);
        } else if (type === "mvhd") {
          const version = bytes[content];
          if (version === 1 && content + 32 <= boxEnd) {
            movieTimescale = dv.getUint32(content + 20);
            if (movieTimescale > 0) writeDuration(dv, content + 24, true, seconds * movieTimescale);
          } else if (version === 0 && content + 20 <= boxEnd) {
            movieTimescale = dv.getUint32(content + 12);
            if (movieTimescale > 0) writeDuration(dv, content + 16, false, seconds * movieTimescale);
          }
        } else if (type === "tkhd") {
          // tkhd duration is expressed in the movie timescale (mvhd).
          if (movieTimescale > 0) {
            const version = bytes[content];
            if (version === 1 && content + 36 <= boxEnd) {
              writeDuration(dv, content + 28, true, seconds * movieTimescale);
            } else if (version === 0 && content + 24 <= boxEnd) {
              writeDuration(dv, content + 20, false, seconds * movieTimescale);
            }
          }
        } else if (type === "mdhd") {
          // mdhd duration is expressed in the track's own media timescale.
          const version = bytes[content];
          if (version === 1 && content + 32 <= boxEnd) {
            const ts = dv.getUint32(content + 20);
            if (ts > 0) writeDuration(dv, content + 24, true, seconds * ts);
          } else if (version === 0 && content + 20 <= boxEnd) {
            const ts = dv.getUint32(content + 12);
            if (ts > 0) writeDuration(dv, content + 16, false, seconds * ts);
          }
        }
        pos = boxEnd;
      }
    }

    walk(0, bytes.length);
    return bytes;
  }

  function defaultGetMux() {
    const scope = typeof window !== "undefined" ? window : root;
    const muxjs = scope && scope.muxjs;
    // mux-mp4.min.js (mp4-only build) exposes the API directly on window.muxjs;
    // the full mux.min.js nests it under muxjs.mp4.
    if (muxjs && muxjs.Transmuxer) return muxjs;
    if (muxjs && muxjs.mp4 && muxjs.mp4.Transmuxer) return muxjs.mp4;
    return null;
  }

  function defaultGetRemux() {
    if (typeof module === "object" && module.exports && typeof require === "function") {
      return require("./mp4-remux.js");
    }
    const scope = typeof window !== "undefined" ? window : root;
    return scope && scope.MP4Remux ? scope.MP4Remux : null;
  }

  /**
   * create({ fetchMap, getMux, getRemux })
   *  - fetchMap(mapInfo, signal) -> Promise<Uint8Array> for #EXT-X-MAP init segments
   *  - getMux() -> mux module (defaults to window.muxjs)
   *  - getRemux() -> remux module (defaults to window.MP4Remux / ./mp4-remux.js)
   */
  function create(options) {
    options = options || {};
    const fetchMap = options.fetchMap || (() => { throw new Error("No map fetcher provided"); });
    const getMux = options.getMux || defaultGetMux;
    const getRemux = options.getRemux || defaultGetRemux;

    const parts = [];
    let mode = null; // "ts" | "fmp4"
    let transmuxer = null;
    let initIndex = -1;
    let totalDuration = 0;
    let hasAudio = false;
    let hasVideo = false;
    let fmp4InitSeen = false;
    let currentMapUrl = null;
    let segmentCount = 0;
    let finished = false;
    let outputParts = null;
    let remuxResult = null;

    function setupTransmuxer() {
      const mux = getMux();
      if (!mux || !mux.Transmuxer) {
        throw new Error("mux.js failed to load (lib/mux-mp4.min.js)");
      }
      transmuxer = new mux.Transmuxer({ keepOriginalTimestamps: false });
      transmuxer.on("data", (segment) => {
        if (segment.initSegment && segment.initSegment.byteLength && initIndex < 0) {
          const info = inspectMp4Init(segment.initSegment);
          if (info.hasAudio) hasAudio = true;
          if (info.hasVideo) hasVideo = true;
          parts.push(toUint8(segment.initSegment));
          initIndex = parts.length - 1;
        }
        if (segment.data && segment.data.byteLength) {
          parts.push(toUint8(segment.data));
        }
      });
    }

    return {
      async pushSegment(rawBytes, segment, signal) {
        const bytes = toUint8(rawBytes);
        if (!bytes.byteLength) return;
        if (finished) throw new Error("MP4 assembler is already finished");
        segmentCount++;

        if (mode === null) {
          if (looksLikeTs(bytes)) {
            mode = "ts";
            setupTransmuxer();
          } else {
            mode = "fmp4";
          }
        }

        if (mode === "fmp4") {
          if (segment && segment.map && segment.map.url) {
            if (currentMapUrl !== segment.map.url) {
              const mapBytes = toUint8(await fetchMap(segment.map, signal));
              const info = inspectMp4Init(mapBytes);
              if (info.hasAudio) hasAudio = true;
              if (info.hasVideo) hasVideo = true;
              parts.push(mapBytes);
              currentMapUrl = segment.map.url;
              fmp4InitSeen = true;
            }
          } else if (!fmp4InitSeen) {
            // Rare: an fMP4 media segment carrying its own init.
            const info = inspectMp4Init(bytes);
            if (info.hasAudio) hasAudio = true;
            if (info.hasVideo) hasVideo = true;
            fmp4InitSeen = true;
          }
          parts.push(bytes);
        } else {
          transmuxer.push(bytes);
          transmuxer.flush();
        }

        const duration = segment && Number(segment.duration);
        if (Number.isFinite(duration) && duration > 0) totalDuration += duration;
      },

      // Raw fMP4 pieces collected so far (init segment + media fragments).
      // Used by multi-part downloads to combine several parts into one remux.
      getFragments() {
        return parts.slice();
      },

      finish() {
        if (finished) return;
        if (mode === "ts" && transmuxer) {
          try {
            transmuxer.flush();
          } catch (e) { /* already flushed after the last segment */ }
        }
        if (!parts.length) throw new Error("No MP4 data was produced by the transmuxer");

        const remuxer = getRemux();
        if (!remuxer || typeof remuxer.remux !== "function") {
          throw new Error("MP4 remuxer failed to load (lib/mp4-remux.js)");
        }

        let result;
        try {
          result = remuxer.remux(parts);
        } catch (err) {
          throw new Error("Could not repack the stream into a standard MP4: " + (err && err.message ? err.message : err));
        }
        finished = true;
        remuxResult = result;
        outputParts = result.parts;
        hasAudio = !!result.hasAudio;
        hasVideo = !!result.hasVideo;
      },

      getResult() {
        return {
          parts: outputParts || [],
          mode,
          hasAudio,
          hasVideo,
          totalDuration,
          segmentCount,
          remux: remuxResult,
          release() {
            if (outputParts) outputParts.length = 0;
            parts.length = 0;
          },
        };
      },
    };
  }

  return {
    create,
    patchInitDuration,
    inspectMp4Init,
    looksLikeTs,
    hasAscii,
  };
});
