// Shared MPEG-DASH manifest / TTML helpers used by both the TV2 offscreen
// extractor (tv2-offscreen.js) and the TV2 subtitle injector
// (tv2-subtitle-injector.js). Loaded as a plain classic script before either
// consumer, so it just defines globals in whatever context includes it.

const byteDecoder = new TextDecoder("utf-8");

function localName(el) {
  return el.localName || el.tagName.split(":").pop();
}

function childrenByLocal(el, name) {
  return [...el.children].filter(child => localName(child) === name);
}

function firstChildByLocal(el, name) {
  return childrenByLocal(el, name)[0] || null;
}

function childBaseUrl(element, inherited) {
  for (const child of element.children) {
    if (localName(child) === "BaseURL" && child.textContent && child.textContent.trim()) {
      return new URL(child.textContent.trim(), inherited).href;
    }
  }
  return inherited;
}

// Returns [{ time, duration }] in the SegmentTemplate's timescale units.
function expandSegmentTimeline(segmentTemplate) {
  const timeline = firstChildByLocal(segmentTemplate, "SegmentTimeline");
  if (!timeline) throw new Error("Subtitle SegmentTemplate has no SegmentTimeline");

  const segments = [];
  let currentTime = null;
  const entries = childrenByLocal(timeline, "S");

  entries.forEach((entry, index) => {
    const duration = Number.parseInt(entry.getAttribute("d"), 10);
    let repeat = Number.parseInt(entry.getAttribute("r") || "0", 10);

    if (entry.hasAttribute("t")) {
      currentTime = Number.parseInt(entry.getAttribute("t"), 10);
    } else if (currentTime === null) {
      currentTime = 0;
    }

    if (repeat < 0) {
      const next = entries[index + 1];
      if (!next || !next.hasAttribute("t")) {
        throw new Error("Cannot expand open-ended SegmentTimeline repeat");
      }
      const nextStart = Number.parseInt(next.getAttribute("t"), 10);
      repeat = Math.max(0, Math.floor((nextStart - currentTime) / duration) - 1);
    }

    for (let i = 0; i <= repeat; i += 1) {
      segments.push({ time: currentTime, duration });
      currentTime += duration;
    }
  });

  return segments;
}

function findSubtitleTracks(root, mpdUrl) {
  const documentBase = childBaseUrl(root, mpdUrl);
  const tracks = [];

  for (const period of childrenByLocal(root, "Period")) {
    const periodBase = childBaseUrl(period, documentBase);

    for (const adaptation of childrenByLocal(period, "AdaptationSet")) {
      const contentType = adaptation.getAttribute("contentType") || "";
      const mimeType = adaptation.getAttribute("mimeType") || "";
      if (contentType !== "text" && !/^(application\/|text\/)/.test(mimeType)) continue;

      const adaptationBase = childBaseUrl(adaptation, periodBase);
      const language = adaptation.getAttribute("lang") || "und";
      const adaptationTemplate = firstChildByLocal(adaptation, "SegmentTemplate");

      for (const representation of childrenByLocal(adaptation, "Representation")) {
        const representationId = representation.getAttribute("id");
        if (!representationId) continue;

        const codecs = (representation.getAttribute("codecs") || adaptation.getAttribute("codecs") || "").toLowerCase();
        if (!codecs.includes("stpp") && !codecs.includes("ttml")) continue;

        const representationBase = childBaseUrl(representation, adaptationBase);
        const segmentTemplate = firstChildByLocal(representation, "SegmentTemplate") || adaptationTemplate;
        if (!segmentTemplate) continue;

        const initialization = segmentTemplate.getAttribute("initialization");
        const media = segmentTemplate.getAttribute("media");
        if (!initialization || !media) continue;

        const segments = expandSegmentTimeline(segmentTemplate);
        tracks.push({
          language,
          representationId,
          mediaTemplate: media,
          times: segments.map(segment => segment.time),
          segments,
          timescale: Number.parseInt(segmentTemplate.getAttribute("timescale") || "1", 10) || 1,
          presentationTimeOffset: Number.parseInt(segmentTemplate.getAttribute("presentationTimeOffset") || "0", 10) || 0,
          baseUrl: representationBase
        });
      }
    }
  }

  return tracks;
}

function substituteTemplate(template, representationId, timeValue) {
  let result = template.split("$RepresentationID$").join(representationId);
  if (timeValue != null) result = result.split("$Time$").join(String(timeValue));
  return result.split("$$").join("$");
}

const TTML_TIME_RE = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/;

function parseTtmlTime(value) {
  value = value.trim();

  if (value.endsWith("ms")) return Number.parseFloat(value.slice(0, -2)) / 1000;
  if (value.endsWith("s")) return Number.parseFloat(value.slice(0, -1));
  if (value.endsWith("m")) return Number.parseFloat(value.slice(0, -1)) * 60;
  if (value.endsWith("h")) return Number.parseFloat(value.slice(0, -1)) * 3600;

  const match = TTML_TIME_RE.exec(value);
  if (!match) throw new Error(`Unsupported TTML timestamp: ${value}`);

  const hours = Number.parseInt(match[1] || "0", 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseFloat(match[3]);
  return hours * 3600 + minutes * 60 + seconds;
}

function pad(value, size = 2) {
  return String(value).padStart(size, "0");
}

// HH:MM:SS.mmm — valid as both a TTML clock time and a WebVTT timestamp.
function formatTimestamp(seconds) {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const secs = Math.floor((milliseconds % 60_000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(milliseconds % 1000, 3)}`;
}
