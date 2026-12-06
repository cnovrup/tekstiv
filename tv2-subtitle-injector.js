// MAIN-world content script for TV2 Play. Replaces the STPP/TTML subtitle
// fragments the player itself fetches with cues from a subtitle file the user
// uploaded through the popup, so the player's own renderer displays the
// replacement text instead of the original captions.
//
// Uses findSubtitleTracks / substituteTemplate / parseTtmlTime / byteDecoder /
// formatTimestamp / localName from dash-ttml-utils.js (loaded first, see
// manifest.json).
(function tv2SubtitleInjector() {
  if (window.__tv2SubInjector) return;
  window.__tv2SubInjector = true;

  const DEBUG = globalThis.TEKSTIV_DEBUG === true; // set in debug-config.js
  const debug = (...args) => { if (DEBUG) console.log("[TV2 injector]", ...args); };
  const warn = (...args) => { if (DEBUG) console.warn("[TV2 injector]", ...args); };

  const TV2_MPD_RE = /single\.mpd(?:[?#]|$)/i;

  // Cues to inject, as [{ start, end, text }] in seconds. Set once the user
  // uploads a subtitle file; until then every request passes through untouched.
  let customCues = null;

  // Exact segment URLs (as produced by substituteTemplate) that the current
  // manifest says are subtitle fragments, mapped to the time window each one
  // covers ({ start, end } in seconds), rebuilt each time a manifest loads.
  let subtitleUrlIndex = new Map();

  // Whether the manifest-derived segment windows line up with the times used
  // inside the TTML. Checked against every segment that carries original cues;
  // if they ever disagree (e.g. an unexpected timeline offset), fall back to
  // windows derived from the original cues only.
  let manifestWindowsTrusted = true;
  const WINDOW_TOLERANCE_SECONDS = 1;

  function resolveUrl(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url);
    }
  }

  function updateSubtitleUrlIndex(mpdText, mpdUrl) {
    try {
      const doc = new DOMParser().parseFromString(mpdText, "application/xml");
      if (doc.querySelector("parsererror")) {
        warn("manifest did not parse as XML, leaving subtitle index unchanged");
        return;
      }

      const tracks = findSubtitleTracks(doc.documentElement, mpdUrl);
      const next = new Map();
      for (const track of tracks) {
        for (const { time, duration } of track.segments) {
          const relative = substituteTemplate(track.mediaTemplate, track.representationId, time);
          const start = (time - track.presentationTimeOffset) / track.timescale;
          next.set(resolveUrl(new URL(relative, track.baseUrl).href), {
            start,
            end: start + duration / track.timescale
          });
        }
      }
      subtitleUrlIndex = next;
      manifestWindowsTrusted = true;
      debug("subtitle URL index rebuilt", { tracks: tracks.length, urls: subtitleUrlIndex.size });
    } catch (error) {
      warn("failed to parse manifest for subtitle injection", error);
    }
  }

  // --- ISO-BMFF box helpers -------------------------------------------------

  function fourCC(view, offset) {
    return String.fromCharCode(
      view.getUint8(offset), view.getUint8(offset + 1),
      view.getUint8(offset + 2), view.getUint8(offset + 3)
    );
  }

  function walkBoxes(buffer, start, end) {
    const view = new DataView(buffer);
    const boxes = [];
    let offset = start;

    while (offset + 8 <= end) {
      let size = view.getUint32(offset, false);
      const type = fourCC(view, offset + 4);
      let headerSize = 8;

      if (size === 1) {
        if (offset + 16 > end) break;
        const hi = view.getUint32(offset + 8, false);
        const lo = view.getUint32(offset + 12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }

      if (size < headerSize || offset + size > end) break;
      boxes.push({ type, start: offset, headerSize, size });
      offset += size;
    }

    return boxes;
  }

  function findTopBox(buffer, type) {
    return walkBoxes(buffer, 0, buffer.byteLength).find(box => box.type === type) || null;
  }

  function findChildBox(buffer, parentBox, type) {
    const boxes = walkBoxes(buffer, parentBox.start + parentBox.headerSize, parentBox.start + parentBox.size);
    return boxes.find(box => box.type === type) || null;
  }

  // Rewrites the sample-size field(s) in moof > traf > trun to match the new
  // mdat payload length. Returns { patched: true } on success, or
  // { patched: false, reason } when the fragment's trun shape isn't one we can
  // safely rewrite (multiple samples, or no explicit per-sample size field).
  function patchTrunSampleSize(buffer, moofBox, newSize) {
    const traf = findChildBox(buffer, moofBox, "traf");
    if (!traf) return { patched: false, reason: "no traf box" };
    const trun = findChildBox(buffer, traf, "trun");
    if (!trun) return { patched: false, reason: "no trun box" };

    const view = new DataView(buffer);
    let pos = trun.start + trun.headerSize;
    const versionAndFlags = view.getUint32(pos, false); pos += 4;
    const flags = versionAndFlags & 0xffffff;
    const sampleCount = view.getUint32(pos, false); pos += 4;

    if (flags & 0x000001) pos += 4; // data_offset
    if (flags & 0x000004) pos += 4; // first_sample_flags

    const hasSize = !!(flags & 0x000200);
    if (!hasSize) return { patched: false, reason: "trun has no per-sample size field" };
    if (sampleCount !== 1) return { patched: false, reason: `unsupported sample count ${sampleCount}` };

    if (flags & 0x000100) pos += 4; // sample_duration, precedes sample_size per entry
    view.setUint32(pos, newSize, false);
    return { patched: true };
  }

  function buildReplacedSegment(originalBuffer, mdatBox, moofBox, newTtmlText) {
    if (findTopBox(originalBuffer, "sidx")) {
      warn("segment has a sidx box; byte-range indexed segments are not supported, skipping replacement");
      return null;
    }

    const payload = new TextEncoder().encode(newTtmlText);
    const newMdatSize = 8 + payload.length;

    if (moofBox) {
      const patchResult = patchTrunSampleSize(originalBuffer, moofBox, payload.length);
      if (!patchResult.patched) {
        warn("cannot patch trun sample size, skipping replacement", patchResult.reason);
        return null;
      }
    }

    const before = new Uint8Array(originalBuffer, 0, mdatBox.start);
    const after = new Uint8Array(originalBuffer, mdatBox.start + mdatBox.size);

    const result = new Uint8Array(before.length + newMdatSize + after.length);
    const resultView = new DataView(result.buffer);
    result.set(before, 0);
    resultView.setUint32(before.length, newMdatSize, false);
    result.set([0x6d, 0x64, 0x61, 0x74], before.length + 4); // 'mdat'
    result.set(payload, before.length + 8);
    result.set(after, before.length + newMdatSize);

    return result.buffer;
  }

  // --- TTML rebuilding -------------------------------------------------------

  function extractTtmlWindow(ttmlText) {
    const doc = new DOMParser().parseFromString(ttmlText, "application/xml");
    if (doc.querySelector("parsererror")) return null;

    let start = null;
    let end = null;

    for (const p of [...doc.getElementsByTagName("*")].filter(el => localName(el) === "p")) {
      const beginValue = p.getAttribute("begin");
      if (!beginValue) continue;

      try {
        const begin = parseTtmlTime(beginValue);
        const endValue = p.getAttribute("end");
        const durationValue = p.getAttribute("dur");
        let cueEnd;
        if (endValue) cueEnd = parseTtmlTime(endValue);
        else if (durationValue) cueEnd = begin + parseTtmlTime(durationValue);
        else continue;

        if (start === null || begin < start) start = begin;
        if (end === null || cueEnd > end) end = cueEnd;
      } catch {
        // Skip cues with timestamps we don't understand.
      }
    }

    return start === null ? null : { start, end };
  }

  function buildReplacedTtml(originalTtmlText, cues) {
    const doc = new DOMParser().parseFromString(originalTtmlText, "application/xml");
    if (doc.querySelector("parsererror")) return null;

    // Segments covering silent stretches may have an empty <body/> or none at
    // all; create body > div in the root's namespace so the new <p> elements
    // land somewhere valid (TTML only allows <div> directly inside <body>).
    const root = doc.documentElement;
    const ns = root.namespaceURI;
    const tag = name => (root.prefix ? `${root.prefix}:${name}` : name);

    let body = [...doc.getElementsByTagName("*")].find(el => localName(el) === "body");
    if (!body) {
      body = doc.createElementNS(ns, tag("body"));
      root.appendChild(body);
    }

    let container = [...body.getElementsByTagName("*")].find(el => localName(el) === "div");
    if (!container) {
      container = doc.createElementNS(ns, tag("div"));
      body.appendChild(container);
    }
    const pTag = tag("p");
    const brTag = tag("br");

    [...container.getElementsByTagName("*")]
      .filter(el => localName(el) === "p")
      .forEach(p => p.remove());

    for (const cue of cues) {
      const p = doc.createElementNS(container.namespaceURI, pTag);
      p.setAttribute("begin", formatTimestamp(cue.start));
      p.setAttribute("end", formatTimestamp(cue.end));

      cue.text.split("\n").forEach((line, index) => {
        if (index > 0) p.appendChild(doc.createElementNS(container.namespaceURI, brTag));
        p.appendChild(doc.createTextNode(line));
      });

      container.appendChild(p);
    }

    const serialized = new XMLSerializer().serializeToString(doc);
    return originalTtmlText.trim().startsWith("<?xml")
      ? `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`
      : serialized;
  }

  function extractTtmlDocument(buffer, mdatBox) {
    return byteDecoder.decode(new Uint8Array(buffer, mdatBox.start + mdatBox.headerSize, mdatBox.size - mdatBox.headerSize));
  }

  // Picks the time window a segment covers. The manifest window is preferred:
  // it spans the whole segment, whereas the original cues may cover only part
  // of it (or nothing, in silent stretches). It is cross-checked against the
  // original cues whenever there are any.
  function chooseSegmentWindow(manifestWindow, cueWindow) {
    if (manifestWindow && cueWindow && manifestWindowsTrusted) {
      // Overlap rather than containment: an original cue crossing a segment
      // boundary may legitimately start before the segment does.
      const consistent =
        cueWindow.end > manifestWindow.start - WINDOW_TOLERANCE_SECONDS &&
        cueWindow.start < manifestWindow.end + WINDOW_TOLERANCE_SECONDS;
      if (!consistent) {
        manifestWindowsTrusted = false;
        warn("manifest segment times do not match TTML cue times; falling back to cue-derived windows", {
          manifestWindow,
          cueWindow
        });
      }
    }

    if (manifestWindow && manifestWindowsTrusted) return manifestWindow;
    return cueWindow;
  }

  function replaceSubtitleSegment(buffer, manifestWindow) {
    const mdat = findTopBox(buffer, "mdat");
    if (!mdat) return null;

    const originalTtml = extractTtmlDocument(buffer, mdat);
    const window_ = chooseSegmentWindow(manifestWindow, extractTtmlWindow(originalTtml));
    if (!window_) return null;

    const overlapping = customCues
      .filter(cue => cue.end > window_.start && cue.start < window_.end)
      .map(cue => ({
        start: Math.max(cue.start, window_.start),
        end: Math.min(cue.end, window_.end),
        text: cue.text
      }));

    const newTtml = buildReplacedTtml(originalTtml, overlapping);
    if (newTtml == null) return null;

    const moof = findTopBox(buffer, "moof");
    return buildReplacedSegment(buffer, mdat, moof, newTtml);
  }

  // --- fetch / XHR interception ----------------------------------------------

  async function interceptSubtitleFetch(url, manifestWindow, originalResponse) {
    if (!originalResponse.ok) return originalResponse;

    try {
      const buffer = await originalResponse.clone().arrayBuffer();
      const replaced = replaceSubtitleSegment(buffer, manifestWindow);
      if (!replaced) return originalResponse;

      debug("replaced subtitle segment", url);
      const headers = new Headers(originalResponse.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(replaced, {
        status: originalResponse.status,
        statusText: originalResponse.statusText,
        headers
      });
    } catch (error) {
      warn("subtitle segment replacement failed, passing through original", url, error);
      return originalResponse;
    }
  }

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = async function (...args) {
      const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;

      if (requestUrl && TV2_MPD_RE.test(requestUrl)) {
        const response = await origFetch.apply(this, args);
        response.clone().text()
          .then(text => updateSubtitleUrlIndex(text, requestUrl))
          .catch(error => warn("failed to read manifest body for indexing", error));
        return response;
      }

      if (requestUrl && customCues && subtitleUrlIndex.has(resolveUrl(requestUrl))) {
        const manifestWindow = subtitleUrlIndex.get(resolveUrl(requestUrl));
        const response = await origFetch.apply(this, args);
        return interceptSubtitleFetch(requestUrl, manifestWindow, response);
      }

      return origFetch.apply(this, args);
    };
    debug("fetch hook installed");
  }

  const OrigXHR = window.XMLHttpRequest;
  if (OrigXHR) {
    function PatchedXHR() {
      const xhr = new OrigXHR();
      let requestUrl = null;
      let isMpd = false;

      const origOpen = xhr.open;
      xhr.open = function (method, url, ...rest) {
        requestUrl = url;
        isMpd = TV2_MPD_RE.test(String(url));
        return origOpen.call(this, method, url, ...rest);
      };

      xhr.addEventListener("load", function () {
        try {
          if (isMpd) {
            if (typeof xhr.responseText === "string") updateSubtitleUrlIndex(xhr.responseText, requestUrl);
            return;
          }

          if (!customCues || !subtitleUrlIndex.has(resolveUrl(requestUrl))) return;

          let buffer = null;
          if (xhr.responseType === "arraybuffer" && xhr.response) buffer = xhr.response;
          else if ((xhr.responseType === "" || xhr.responseType === "text") && typeof xhr.responseText === "string") {
            buffer = new TextEncoder().encode(xhr.responseText).buffer;
          }
          if (!buffer) return;

          const replaced = replaceSubtitleSegment(buffer, subtitleUrlIndex.get(resolveUrl(requestUrl)));
          if (!replaced) return;

          debug("replaced subtitle segment via XHR", requestUrl);
          if (xhr.responseType === "arraybuffer") {
            Object.defineProperty(xhr, "response", { value: replaced, configurable: true });
          } else {
            const text = byteDecoder.decode(new Uint8Array(replaced));
            Object.defineProperty(xhr, "response", { value: text, configurable: true });
            Object.defineProperty(xhr, "responseText", { value: text, configurable: true });
          }
        } catch (error) {
          warn("XHR subtitle replacement failed", error);
        }
      });

      return xhr;
    }
    PatchedXHR.prototype = OrigXHR.prototype;
    // Inherit static members (XMLHttpRequest.DONE etc.) so page code comparing
    // readyState against them keeps working.
    Object.setPrototypeOf(PatchedXHR, OrigXHR);
    window.XMLHttpRequest = PatchedXHR;
    debug("XHR hook installed");
  }

  window.addEventListener("message", event => {
    if (event.source !== window) return;
    if (!event.data?.__tv2InjectorCues) return;

    customCues = event.data.cues;
    debug("custom cues received", { count: customCues.length, label: event.data.label });
  });

  debug("armed on page", location.href);
})();
