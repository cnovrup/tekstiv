// Offscreen document: extracts unencrypted MPEG-DASH STPP/TTML subtitles from a
// TV2 Play `single.mpd`. This is a JS port of extract_dash_subtitles.py, run in
// an offscreen page because the MV3 service worker has no DOMParser.
//
// MPD parsing / TTML timestamp helpers (localName, expandSegmentTimeline,
// findSubtitleTracks, substituteTemplate, parseTtmlTime, byteDecoder, pad) are
// defined in dash-ttml-utils.js, loaded before this file in tv2-offscreen.html.

const DEBUG = true;
const debug = (...args) => { if (DEBUG) console.log("[TV2 offscreen]", ...args); };
const warn = (...args) => { if (DEBUG) console.warn("[TV2 offscreen]", ...args); };

function extractTtmlDocument(buffer) {
  const text = byteDecoder.decode(new Uint8Array(buffer));

  const starts = [text.indexOf("<?xml"), text.indexOf("<tt"), text.indexOf("<tt:tt")]
    .filter(position => position >= 0);
  if (!starts.length) return null;

  const start = Math.min(...starts);
  const ends = [];
  for (const closing of ["</tt>", "</tt:tt>"]) {
    const position = text.indexOf(closing, start);
    if (position >= 0) ends.push(position + closing.length);
  }
  if (!ends.length) return null;

  return text.slice(start, Math.min(...ends));
}

function elementText(element) {
  const parts = [];

  const walk = node => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        parts.push(child.data);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (localName(child) === "br") parts.push("\n");
        walk(child);
      }
    }
  };

  walk(element);
  // The XML parser has already decoded entities in the text nodes.
  const lines = parts.join("").split("\n").map(line => line.split(/\s+/).filter(Boolean).join(" "));
  return lines.filter(Boolean).join("\n").trim();
}

function ttmlToCues(documents) {
  const parser = new DOMParser();
  const cues = [];

  for (const xmlText of documents) {
    const doc = parser.parseFromString(xmlText, "application/xml");
    if (doc.querySelector("parsererror")) continue;

    const paragraphs = [...doc.getElementsByTagName("*")].filter(el => localName(el) === "p");
    for (const paragraph of paragraphs) {
      const beginValue = paragraph.getAttribute("begin");
      const endValue = paragraph.getAttribute("end");
      const durationValue = paragraph.getAttribute("dur");
      if (!beginValue) continue;

      let begin;
      let end;
      try {
        begin = parseTtmlTime(beginValue);
        if (endValue) end = parseTtmlTime(endValue);
        else if (durationValue) end = begin + parseTtmlTime(durationValue);
        else continue;
      } catch {
        continue;
      }

      const text = elementText(paragraph);
      if (text) cues.push([begin, end, text]);
    }
  }

  // Remove exact duplicates while preserving chronological order.
  const seen = new Set();
  const unique = [];
  for (const cue of cues) {
    const key = `${cue[0]}|${cue[1]}|${cue[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(cue);
    }
  }
  unique.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return unique;
}

function formatVttTime(seconds) {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const secs = Math.floor((milliseconds % 60_000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(milliseconds % 1000, 3)}`;
}

function cuesToVtt(cues) {
  const body = cues
    .map(([begin, end, text]) => `${formatVttTime(begin)} --> ${formatVttTime(end)}\n${text}`)
    .join("\n\n");
  return `WEBVTT\n\n${body}${cues.length ? "\n" : ""}`;
}

async function extractTv2Subtitles(mpdUrl, language, tabId) {
  debug("fetching MPD", mpdUrl);
  const response = await fetch(mpdUrl, { cache: "no-store" });
  if (!response.ok) throw new Error(`Manifest request failed (HTTP ${response.status}).`);

  const mpdText = await response.text();
  const doc = new DOMParser().parseFromString(mpdText, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("The MPD manifest is not valid XML.");

  const tracks = findSubtitleTracks(doc.documentElement, mpdUrl);
  if (!tracks.length) throw new Error("No STPP/TTML subtitle tracks found in the manifest.");

  let matching = tracks.filter(track => track.language.toLowerCase() === language.toLowerCase());
  if (!matching.length) {
    debug(`no '${language}' track; falling back to first available`, tracks.map(t => t.language));
    matching = [tracks[0]];
  }
  const track = matching[0];
  const total = track.times.length;
  debug("using track", { language: track.language, id: track.representationId, segments: total });

  const documents = [];
  for (let index = 0; index < total; index += 1) {
    const relative = substituteTemplate(track.mediaTemplate, track.representationId, track.times[index]);
    const url = new URL(relative, track.baseUrl).href;

    const segmentResponse = await fetch(url, { cache: "no-store" });
    if (!segmentResponse.ok) {
      warn("segment fetch failed", { url, status: segmentResponse.status });
      continue;
    }

    const xmlText = extractTtmlDocument(await segmentResponse.arrayBuffer());
    if (xmlText) documents.push(xmlText);

    if (tabId != null) {
      chrome.runtime.sendMessage({ target: "background", type: "TV2_PROGRESS", tabId, done: index + 1, total })
        .catch(() => {});
    }
  }

  if (!documents.length) throw new Error("No readable TTML documents were found in the segments.");

  const cues = ttmlToCues(documents);
  if (!cues.length) throw new Error("No subtitle cues could be parsed from the TTML.");

  debug("extraction complete", { cues: cues.length, language: track.language });
  return { vtt: cuesToVtt(cues), cueCount: cues.length, language: track.language };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return false;

  if (message.type === "TV2_EXTRACT") {
    debug("TV2_EXTRACT received", { mpdUrl: message.mpdUrl, language: message.language });
    extractTv2Subtitles(message.mpdUrl, message.language || "da", message.tabId)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => {
        warn("extraction failed", error);
        sendResponse({ ok: false, error: error?.message || String(error) });
      });
    return true;
  }

  return false;
});

debug("offscreen extractor ready");
