/*
 * Minimal HLS (M3U8) playlist parser for VOD streams.
 * Exposes `HLSParser` in the browser and `module.exports` in Node for tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.HLSParser = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function resolveUrl(base, relative) {
    try {
      return new URL(relative, base).href;
    } catch (e) {
      return relative;
    }
  }

  function splitLines(text) {
    return String(text || "")
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map(function (line) { return line.trim(); });
  }

  /** Parse an attribute list such as BANDWIDTH=1280000,CODECS="avc1.4d401f,mp4a.40.2". */
  function parseAttributes(input) {
    var attrs = {};
    if (!input) return attrs;
    var re = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
    var m;
    while ((m = re.exec(input))) {
      var value = m[2].trim();
      if (value.length >= 2 && value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') {
        value = value.slice(1, -1);
      }
      attrs[m[1].toUpperCase()] = value;
    }
    return attrs;
  }

  function isMaster(text) {
    return /^[ \t]*#EXT-X-STREAM-INF:/m.test(String(text || ""));
  }

  function isMedia(text) {
    return /^[ \t]*#EXTINF:/m.test(String(text || ""));
  }

  function parseMaster(text, baseUrl) {
    var lines = splitLines(text);
    if (lines.indexOf("#EXTM3U") === -1) {
      throw new Error("Not an M3U8 playlist (missing #EXTM3U)");
    }
    var variants = [];
    var audioRenditions = [];
    var subtitleRenditions = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;

      if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
        var attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
        var j = i + 1;
        while (j < lines.length && (!lines[j] || lines[j].charAt(0) === "#")) j++;
        if (j >= lines.length) continue;
        var uri = lines[j];

        var rm = (attrs.RESOLUTION || "").match(/^(\d+)x(\d+)$/i);
        var resolution = rm ? { width: Number(rm[1]), height: Number(rm[2]) } : null;
        variants.push({
          url: resolveUrl(baseUrl, uri),
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          averageBandwidth: Number(attrs["AVERAGE-BANDWIDTH"]) || null,
          resolution: resolution,
          frameRate: attrs["FRAME-RATE"] || null,
          codecs: attrs.CODECS || "",
          audioGroup: attrs.AUDIO || null,
          videoGroup: attrs.VIDEO || null,
          name: attrs.NAME || null,
          order: variants.length,
        });
        i = j;
        continue;
      }

      if (line.indexOf("#EXT-X-MEDIA:") === 0) {
        var mediaAttrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
        var item = {
          type: (mediaAttrs.TYPE || "").toUpperCase(),
          groupId: mediaAttrs["GROUP-ID"] || null,
          name: mediaAttrs.NAME || null,
          language: mediaAttrs.LANGUAGE || null,
          isDefault: mediaAttrs.DEFAULT === "YES",
          autoselect: mediaAttrs.AUTOSELECT === "YES",
          forced: mediaAttrs.FORCED === "YES",
          uri: mediaAttrs.URI ? resolveUrl(baseUrl, mediaAttrs.URI) : null,
          channels: mediaAttrs.CHANNELS || null,
        };
        if (item.type === "AUDIO") audioRenditions.push(item);
        else if (item.type === "SUBTITLES") subtitleRenditions.push(item);
      }
    }

    return {
      variants: variants,
      audioRenditions: audioRenditions,
      subtitleRenditions: subtitleRenditions,
    };
  }

  function parseByteRange(value) {
    var m = String(value || "").trim().match(/^(\d+)(?:@(\d+))?$/);
    if (!m) return null;
    return {
      length: Number(m[1]),
      offset: m[2] !== undefined ? Number(m[2]) : null,
    };
  }

  function parseMedia(text, baseUrl) {
    var lines = splitLines(text);
    if (lines.indexOf("#EXTM3U") === -1) {
      throw new Error("Not an M3U8 playlist (missing #EXTM3U)");
    }

    var mediaSequence = 0;
    var targetDuration = null;
    var playlistType = null;
    var endList = false;
    var currentKey = null;
    var currentMap = null;
    var pendingDuration = null;
    var pendingByteRange = null;
    var lastRangeEnd = new Map();
    var segments = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;

      if (line.charAt(0) === "#") {
        if (line.indexOf("#EXT-X-MEDIA-SEQUENCE:") === 0) {
          mediaSequence = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10) || 0;
        } else if (line.indexOf("#EXT-X-TARGETDURATION:") === 0) {
          targetDuration = Number(line.slice("#EXT-X-TARGETDURATION:".length)) || null;
        } else if (line.indexOf("#EXT-X-PLAYLIST-TYPE:") === 0) {
          playlistType = line.slice("#EXT-X-PLAYLIST-TYPE:".length).trim();
        } else if (line === "#EXT-X-ENDLIST") {
          endList = true;
        } else if (line.indexOf("#EXTINF:") === 0) {
          var d = parseFloat(line.slice("#EXTINF:".length));
          pendingDuration = Number.isFinite(d) ? d : 0;
        } else if (line.indexOf("#EXT-X-KEY:") === 0) {
          var keyAttrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
          var method = (keyAttrs.METHOD || "NONE").toUpperCase();
          if (method === "NONE") {
            currentKey = null;
          } else {
            currentKey = {
              method: method,
              uri: keyAttrs.URI ? resolveUrl(baseUrl, keyAttrs.URI) : null,
              iv: keyAttrs.IV || null,
              keyFormat: keyAttrs.KEYFORMAT || "identity",
              keyFormatVersions: keyAttrs.KEYFORMATVERSIONS || null,
            };
          }
        } else if (line.indexOf("#EXT-X-MAP:") === 0) {
          var mapAttrs = parseAttributes(line.slice("#EXT-X-MAP:".length));
          currentMap = mapAttrs.URI
            ? { url: resolveUrl(baseUrl, mapAttrs.URI), byterange: parseByteRange(mapAttrs.BYTERANGE) }
            : null;
        } else if (line.indexOf("#EXT-X-BYTERANGE:") === 0) {
          pendingByteRange = parseByteRange(line.slice("#EXT-X-BYTERANGE:".length));
        }
        continue;
      }

      // A URI line only starts a segment after an #EXTINF tag.
      if (pendingDuration === null) continue;

      var url = resolveUrl(baseUrl, line);
      var segmentRange = null;
      if (pendingByteRange) {
        var offset = pendingByteRange.offset;
        if (offset === null) {
          offset = lastRangeEnd.has(url) ? lastRangeEnd.get(url) : 0;
        }
        segmentRange = { offset: offset, length: pendingByteRange.length };
        lastRangeEnd.set(url, offset + pendingByteRange.length);
      } else {
        lastRangeEnd.delete(url);
      }

      segments.push({
        url: url,
        duration: pendingDuration,
        sequence: mediaSequence + segments.length,
        key: currentKey ? Object.assign({}, currentKey) : null,
        map: currentMap
          ? Object.assign({}, currentMap, {
              byterange: currentMap.byterange ? Object.assign({}, currentMap.byterange) : null,
            })
          : null,
        byterange: segmentRange,
      });
      pendingDuration = null;
      pendingByteRange = null;
    }

    return {
      segments: segments,
      mediaSequence: mediaSequence,
      targetDuration: targetDuration,
      playlistType: playlistType,
      endList: endList,
      isLive: !endList,
    };
  }

  return {
    resolveUrl: resolveUrl,
    parseAttributes: parseAttributes,
    isMaster: isMaster,
    isMedia: isMedia,
    parseMaster: parseMaster,
    parseMedia: parseMedia,
  };
});
