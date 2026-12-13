const DR_PAGE_PATH_PREFIXES = ["/drtv/", "/tv/"];
importScripts("debug-config.js");
const DEBUG = globalThis.TEKSTIV_DEBUG === true; // set in debug-config.js
const FIRST_SEGMENT_NUMBER = 0;
const SUBTITLE_TRACK_FROM = "/subtitles/Foreign-";
const SUBTITLE_TRACK_TO = "/subtitles/Foreign_HardOfHearing-";

// DR serves subtitle segments from Akamai hosts like drod22a.akamaized.net. The
// extension detects segment_<number>.vtt requests on a matching host, then
// probes sequentially. Keep DR_SUBTITLE_REQUEST_FILTER in sync with this.
const DR_SUBTITLE_HOST_RE = /^drod[a-z0-9-]*\.akamaized\.net$/i;
const DR_SUBTITLE_REQUEST_FILTER = "https://*.akamaized.net/*segment_*.vtt*";

// TV2 Play serves subtitles inside an MPEG-DASH manifest instead of ready-made
// .vtt segments. We detect the manifest request and hand the URL to an offscreen
// document that parses the DASH/TTML XML (see tv2-offscreen.js).
const TV2_PAGE_PATH_PREFIX = "/afspil/";
const TV2_MPD_RE = /single\.mpd(?:[?#]|$)/i;
const OFFSCREEN_URL = "tv2-offscreen.html";

// The extraction running in each tab, as a run object ({ pageUrl }). A new page
// in the tab (reload, navigating to another episode, closing the tab)
// supersedes the run: it may still be fetching, but its results are dropped,
// and the new page can start its own extraction straight away.
const activeDownloadsByTab = new Map();

class SupersededRunError extends Error {
  constructor() {
    super("The page changed while subtitles were being extracted.");
  }
}

function startRun(tabId, pageUrl) {
  const run = { pageUrl };
  activeDownloadsByTab.set(tabId, run);
  return run;
}

function isCurrentRun(tabId, run) {
  return activeDownloadsByTab.get(tabId) === run;
}

function endRun(tabId, run) {
  if (isCurrentRun(tabId, run)) activeDownloadsByTab.delete(tabId);
}

function supersedeRun(tabId) {
  if (activeDownloadsByTab.delete(tabId)) debug("extraction superseded", tabId);
}

function supersedeRunForOtherPage(tabId, pageUrl) {
  const run = activeDownloadsByTab.get(tabId);
  if (run && !isSamePage(run.pageUrl, pageUrl)) supersedeRun(tabId);
}

// Writes an extraction's status, or throws SupersededRunError when the tab
// has moved on, so a late result never overwrites the new page's state.
async function setRunStatus(tabId, run, status) {
  if (!isCurrentRun(tabId, run)) throw new SupersededRunError();
  await setStatus(tabId, status);
}

async function setRunFiles(tabId, run, vtt, srt) {
  if (!isCurrentRun(tabId, run)) throw new SupersededRunError();
  await setFiles(tabId, vtt, srt);
}
let creatingOffscreen = null;

function debug(...args) {
  if (DEBUG) console.log("[DR VTT background]", ...args);
}

function warn(...args) {
  if (DEBUG) console.warn("[DR VTT background]", ...args);
}

function statusKey(tabId) {
  return `status:${tabId}`;
}

async function setStatus(tabId, status) {
  await chrome.storage.session.set({ [statusKey(tabId)]: status });
  updateBadge(tabId, status);
  debug("status updated", {
    tabId,
    state: status.state,
    candidateUrl: status.candidateUrl,
    generationCandidateUrl: status.generationCandidateUrl,
    baseUrl: status.baseUrl,
    startSegmentNumber: status.startSegmentNumber,
    segmentCount: status.segmentCount,
    lastTriedUrl: status.lastTriedUrl,
    error: status.error
  });
}

async function getStatus(tabId) {
  const stored = await chrome.storage.session.get(statusKey(tabId));
  return stored[statusKey(tabId)] || { state: "idle" };
}

// The finished subtitle text lives under its own key rather than in the
// status: the popup polls the status every 700 ms, and the status is rewritten
// after every segment, so it should stay small. Data URLs for the download are
// built only when a download is requested.
function filesKey(tabId) {
  return `files:${tabId}`;
}

async function setFiles(tabId, vtt, srt) {
  await chrome.storage.session.set({ [filesKey(tabId)]: { vtt, srt } });
}

async function getFiles(tabId) {
  const stored = await chrome.storage.session.get(filesKey(tabId));
  return stored[filesKey(tabId)] || null;
}

async function clearTabState(tabId) {
  await chrome.storage.session.remove([statusKey(tabId), filesKey(tabId)]);
  updateBadge(tabId, null);
}

// The toolbar icon shows a green ✓ badge once a tab's file is ready and a
// red "!" when an extraction failed, so the popup needn't be opened to check.
const BADGE_COLORS = { ready: "#137333", error: "#b3261e" };

function badgeFor(status) {
  if (["ready", "downloaded"].includes(status?.state) && status.hasFiles) {
    return { text: "✓", color: BADGE_COLORS.ready };
  }
  // Only failed extractions; "not a supported page" errors have no candidate.
  if (status?.state === "error" && status.candidateUrl) {
    return { text: "!", color: BADGE_COLORS.error };
  }
  return { text: "" };
}

function updateBadge(tabId, status) {
  const badge = badgeFor(status);
  // The tab may already be gone; a failed badge update is harmless.
  const ignore = error => debug("badge update failed", error?.message || error);
  chrome.action.setBadgeText({ tabId, text: badge.text }).catch(ignore);
  if (badge.color) chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color }).catch(ignore);
}

function textToDataUrl(text, mimeType) {
  return `data:${mimeType};charset=utf-8,${encodeURIComponent(text)}`;
}

function isDrTvEpisodeUrl(urlString) {
  try {
    const url = new URL(urlString);
    return (url.hostname === "dr.dk" || url.hostname === "www.dr.dk") &&
      DR_PAGE_PATH_PREFIXES.some(prefix => url.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}

function isTv2EpisodeUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.hostname === "play.tv2.dk" && url.pathname.startsWith(TV2_PAGE_PATH_PREFIX);
  } catch {
    return false;
  }
}

// True when both URLs are the same episode page. Query strings and hashes are
// ignored: the players can rewrite them during playback, and treating that as a
// new page would throw away a finished subtitle file.
function isSamePage(a, b) {
  if (!a || !b) return false;
  try {
    const urlA = new URL(a);
    const urlB = new URL(b);
    return urlA.origin === urlB.origin && urlA.pathname === urlB.pathname;
  } catch {
    return a === b;
  }
}

function isSupportedPageUrl(urlString) {
  return isDrTvEpisodeUrl(urlString) || isTv2EpisodeUrl(urlString);
}

function isDrSubtitleHost(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === "https:" && DR_SUBTITLE_HOST_RE.test(url.hostname);
  } catch {
    return false;
  }
}

function getSegmentInfo(urlString) {
  if (!isDrSubtitleHost(urlString)) return null;

  const match = urlString.match(/^(.*\/segment_)(\d+)\.vtt([?#].*)?$/i);
  if (!match) return null;

  return {
    baseUrl: match[1],
    segmentPrefix: match[1],
    firstSeenSegmentNumber: Number.parseInt(match[2], 10),
    segmentSuffix: match[3] || ""
  };
}

function makeSegmentUrl(baseUrl, segmentNumber, segmentSuffix = "") {
  return `${baseUrl}${segmentNumber}.vtt${segmentSuffix}`;
}

function normalizeSubtitleTrackUrl(urlString) {
  return String(urlString).replace(SUBTITLE_TRACK_FROM, SUBTITLE_TRACK_TO);
}

function makeFileName(pageUrl, extension = "vtt") {
  try {
    const url = new URL(pageUrl);
    const slug = url.pathname
      .split("/")
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-z0-9_-]+/gi, "-")
      .replace(/^-+|-+$/g, "") || "drtv-subtitles";
    return `${slug}.${extension}`;
  } catch {
    return `drtv-subtitles.${extension}`;
  }
}

// Site names the players put around the episode title in document.title /
// og:title, e.g. "Borgen: Sæson 2 – Afsnit 3 | DRTV" or "DRTV - Borgen".
const SITE_NAME_RE = "(?:DR ?TV|TV ?2 Play)";
const SITE_SUFFIX_RE = new RegExp(`\\s*[|–—-]\\s*${SITE_NAME_RE}\\s*$`, "i");
const SITE_PREFIX_RE = new RegExp(`^\\s*${SITE_NAME_RE}\\s*[|–—-]\\s*`, "i");
// Titles the sites show on their front pages ("DRTV - Stream TV online her",
// "TV 2 Play - Serier, nyheder og underholdning"), i.e. not an episode name.
const GENERIC_TITLE_RE = new RegExp(`^(?:${SITE_NAME_RE}|Stream TV online.*|Serier, nyheder og underholdning)$`, "i");
const FILE_NAME_MAX_LENGTH = 120;

// Turns a page title into a safe file name stem, or null when the title is
// empty or just the site's own name (e.g. the page has not set it yet).
function cleanEpisodeTitle(title) {
  let text = String(title || "").replace(/\s+/g, " ").trim();
  text = text.replace(SITE_SUFFIX_RE, "").replace(SITE_PREFIX_RE, "").trim();
  if (!text || GENERIC_TITLE_RE.test(text)) return null;

  text = text
    .replace(/\s*:\s*/g, " - ")                // "Serie: Sæson 1" -> "Serie - Sæson 1"
    .replace(/[<>"/\\|?*\u0000-\u001f]/g, "") // characters not allowed in file names
    .replace(/\s+/g, " ")
    .slice(0, FILE_NAME_MAX_LENGTH)
    .replace(/^[\s.]+|[\s.]+$/g, "");         // no leading/trailing dots or spaces
  return text || null;
}

// Builds "Title - S01E09" from TV2 Play's player heading ("The Julekalender:
// 9. december", kept whole apart from file-name cleanup) and its episode
// label's title attribute ("Sæson 1, Episode 9"). Returns null when the
// heading is missing.
function tv2PlayerEpisodeName(player) {
  const heading = cleanEpisodeTitle(player?.heading);
  if (!heading) return null;

  const numbers = String(player.episodeLabel || "").match(/Sæson\s*(\d+)\D+?(\d+)/i);
  if (!numbers) return heading;
  return `${heading} - S${numbers[1].padStart(2, "0")}E${numbers[2].padStart(2, "0")}`;
}

// Asks the page (subtitle-bridge.js in the top frame) what the episode is
// called, so the files can be named after it instead of the URL slug.
// Resolves to { name, source } with source "player" (TV2's episode heading)
// or "title" (document.title / og:title), or null when nothing usable.
async function getEpisodeName(tabId) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: "GET_PAGE_TITLE" }, { frameId: 0 });
    const fromPlayer = tv2PlayerEpisodeName(reply?.player);
    if (fromPlayer) return { name: fromPlayer, source: "player" };
    const fromTitle = cleanEpisodeTitle(reply?.title) || cleanEpisodeTitle(reply?.ogTitle);
    return fromTitle ? { name: fromTitle, source: "title" } : null;
  } catch (error) {
    debug("could not read page title", error?.message || error);
    return null;
  }
}

// Names the files after the episode. A name read from the player is never
// replaced by a page-title one (the overlay may just be hidden right now),
// but a fresh player name replaces an older one.
async function nameFilesAfterEpisode(tabId, status) {
  const episode = await getEpisodeName(tabId);
  if (!episode) return;
  if (status.nameSource === "player" && episode.source !== "player") return;
  status.filename = `${episode.name}.vtt`;
  status.srtFilename = `${episode.name}.srt`;
  status.nameSource = episode.source;
}

// Statuses that plainly mean "no such segment". DR's CDN may also answer 403
// past the last segment, but 403 (or 401) is also what an expired token
// gives, so those are only accepted as the end after confirmEndOfSegments.
const SEGMENT_MISSING_STATUSES = [404, 410];

const SEGMENT_FETCH_ATTEMPTS = 3;
const SEGMENT_RETRY_DELAYS_MS = [500, 1500];

// Client errors other than timeouts/rate limiting mean "no such segment",
// i.e. we've walked past the last one. Anything else is worth retrying.
function isEndOfSegmentsStatus(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

// Fetches one segment, retrying transient failures (network errors, 408, 429,
// 5xx). Resolves to { text } on 200, { end: status } past the last segment,
// and throws when the segment stays unavailable after all attempts.
async function fetchSegmentWithRetry(segmentUrl) {
  let lastProblem = "";

  for (let attempt = 1; attempt <= SEGMENT_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(segmentUrl, { cache: "no-store" });
      if (response.status === 200) return { text: await response.text() };
      if (isEndOfSegmentsStatus(response.status)) return { end: response.status };
      lastProblem = `HTTP ${response.status}`;
    } catch (error) {
      lastProblem = error?.message || String(error);
    }

    if (attempt < SEGMENT_FETCH_ATTEMPTS) {
      const delay = SEGMENT_RETRY_DELAYS_MS[attempt - 1] ?? SEGMENT_RETRY_DELAYS_MS.at(-1);
      warn("segment fetch failed, retrying", { segmentUrl, attempt, lastProblem, delay });
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw new Error(`Subtitle segment could not be fetched after ${SEGMENT_FETCH_ATTEMPTS} attempts (${lastProblem}).`);
}

// Called when segment n answered with a client error after n-1 segments were
// fetched. A 404/410 is the end. For other statuses (401/403 and the like),
// the previous segment is fetched again: if it still loads, segment n just
// doesn't exist; if it is refused too, access was lost (e.g. an expired CDN
// token) and stopping here would silently cut the subtitles short.
async function confirmEndOfSegments(endStatus, previousSegmentUrl) {
  if (SEGMENT_MISSING_STATUSES.includes(endStatus)) return;
  let recheckStatus;
  try {
    recheckStatus = (await fetch(previousSegmentUrl, { cache: "no-store" })).status;
  } catch (error) {
    recheckStatus = error?.message || String(error);
  }
  if (recheckStatus === 200) return;
  throw new Error(`Subtitle segments stopped loading partway (HTTP ${endStatus}, the previous segment now gives ${typeof recheckStatus === "number" ? `HTTP ${recheckStatus}` : recheckStatus}). Try again, or reload the page.`);
}

// HLS WebVTT segments repeat cues that straddle a segment boundary. Drops cue
// blocks whose start/end/text were already seen in an earlier segment; header
// and NOTE/STYLE blocks (no timing line) pass through.
function dropRepeatedCues(segmentText, seenCueKeys) {
  return segmentText
    .split(/\n{2,}/)
    .filter(block => {
      const lines = block.split("\n");
      const timingIndex = lines.findIndex(line => parseVttTimingLine(line));
      if (timingIndex === -1) return block.trim() !== "";

      const timing = parseVttTimingLine(lines[timingIndex]);
      const key = [timing.start, timing.end, ...lines.slice(timingIndex + 1).map(line => line.trim())].join("\n");
      if (seenCueKeys.has(key)) return false;
      seenCueKeys.add(key);
      return true;
    })
    .join("\n\n");
}

function normalizeVttSegment(text, isFirstSegment) {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (isFirstSegment) return normalized;
  let body = normalized.replace(/^WEBVTT(?:\n|\s)*?/i, "").trim();
  body = body.replace(/^X-TIMESTAMP.*\r?\n/mg, "").trim();
  return body;
}

function parseVttTimingLine(line) {
  const match = line.match(/^\s*((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})(?:\s+.*)?$/);
  if (!match) return null;

  return {
    start: normalizeSrtTimestamp(match[1]),
    end: normalizeSrtTimestamp(match[2])
  };
}

function normalizeSrtTimestamp(timestamp) {
  const parts = timestamp.split(":");
  if (parts.length === 2) parts.unshift("00");

  const [hours, minutes, seconds] = parts;
  return [
    hours.padStart(2, "0"),
    minutes.padStart(2, "0"),
    seconds.replace(".", ",")
  ].join(":");
}

function cleanSrtTextLine(line) {
  return line
    .replace(/<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/g, "")
    .replace(/<([^>]+)>/g, (match, tag) => {
      const tagName = tag.replace(/^\//, "").split(/[\s.]/)[0].toLowerCase();
      return ["i", "b", "u"].includes(tagName) ? match : "";
    })
    .replace(/&nbsp;/g, " ")
    .trimEnd();
}

function convertSrtToVtt(srtText) {
  const normalized = srtText.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
  const vttCues = normalized.split(/\n{2,}/).filter(b => b.trim()).map(block => {
    const lines = block.trim().split("\n");
    let i = /^\d+\s*$/.test(lines[0]) ? 1 : 0;
    if (i >= lines.length) return null;
    const timingLine = lines[i].replace(/(\d{2}),(\d{3})/g, "$1.$2");
    const textLines = lines.slice(i + 1);
    if (!textLines.some(l => l.trim())) return null;
    return [timingLine, ...textLines].join("\n");
  }).filter(Boolean);
  return "WEBVTT\n\n" + vttCues.join("\n\n") + (vttCues.length ? "\n" : "");
}

// Parses a WEBVTT document into [{ start, end, textLines }], with start/end in
// SRT's "HH:MM:SS,mmm" form and text lines stripped of non-SRT markup. Header,
// NOTE, STYLE and REGION blocks and cues without text are skipped.
function parseVttCueBlocks(vttText) {
  const lines = vttText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const cues = [];
  let block = [];

  const flushBlock = () => {
    const blockLines = block.map(line => line.trimEnd());
    block = [];
    if (!blockLines.length) return;

    const firstLine = blockLines[0].trim();
    if (/^WEBVTT(?:\s|$)/i.test(firstLine)) return;
    if (/^(NOTE|STYLE|REGION)(?:\s|$)/i.test(firstLine)) return;

    const timingIndex = blockLines.findIndex(line => parseVttTimingLine(line));
    if (timingIndex === -1) return;

    const timing = parseVttTimingLine(blockLines[timingIndex]);
    const textLines = blockLines
      .slice(timingIndex + 1)
      .map(cleanSrtTextLine)
      .filter(line => line.trim() !== "");
    if (!textLines.length) return;

    cues.push({ start: timing.start, end: timing.end, textLines });
  };

  for (const line of lines) {
    if (line.trim() === "") flushBlock();
    else block.push(line);
  }
  flushBlock();

  return cues;
}

// Hard-of-hearing subtitles describe sounds ("[musik]", "(DØR SMÆKKER)") and
// name speakers ("PETER: Hej"). removeSoundDescriptions keeps only the spoken
// lines: it drops bracketed/parenthesised text, upper-case speaker labels and
// lines of only music notes, then removes cues left without text.
const SOUND_DESCRIPTION_RE = /\[[^\]]*\]|\([^)]*\)/g;
// Speaker labels are upper-case letters (spaces, hyphens and apostrophes
// allowed) and a colon not followed by a digit, so "KL. 12:00" and "TV2:"
// stay. A short upper-case word such as "OK:" still looks like a name.
const SPEAKER_LABEL_RE = /^((?:<[^>]+>)*\s*-?\s*)[A-ZÆØÅÄÖÜ][A-ZÆØÅÄÖÜ '-]*[A-ZÆØÅÄÖÜ]:(?!\d)\s*/;

function cueLineText(line) {
  return line.replace(/<[^>]+>/g, "").replace(/^\s*-\s*/, "").trim();
}

function removeSoundDescriptionsFromLine(line) {
  const cleaned = line
    .replace(SOUND_DESCRIPTION_RE, "")
    .replace(SPEAKER_LABEL_RE, "$1")
    .replace(/<(\w+)[^>]*>\s*<\/\1>/g, "") // tags left empty, e.g. "<i></i>"
    .replace(/\s{2,}/g, " ")
    .trim();
  const text = cueLineText(cleaned);
  if (!text || /^[♪♫\s]+$/.test(text)) return null;
  return cleaned;
}

function removeSoundDescriptions(vttText) {
  return vttText
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map(block => {
      const lines = block.split("\n");
      const timingIndex = lines.findIndex(line => parseVttTimingLine(line));
      if (timingIndex === -1) return block;
      const textLines = lines.slice(timingIndex + 1).map(removeSoundDescriptionsFromLine).filter(line => line !== null);
      if (!textLines.length) return null;
      return [...lines.slice(0, timingIndex + 1), ...textLines].join("\n");
    })
    .filter(block => block !== null && block.trim() !== "")
    .join("\n\n") + "\n";
}

async function getDialogueOnlySetting() {
  const stored = await chrome.storage.local.get("dialogueOnly");
  return stored.dialogueOnly === true;
}

function convertVttToSrt(vttText) {
  const cues = parseVttCueBlocks(vttText);
  return cues
    .map((cue, index) => [
      String(index + 1),
      `${cue.start} --> ${cue.end}`,
      ...cue.textLines
    ].join("\n"))
    .join("\n\n") + (cues.length ? "\n" : "");
}

// Accepts the "HH:MM:SS,mmm" format that parseVttTimingLine/normalizeSrtTimestamp
// produce and converts it to seconds.
function vttTimestampToSeconds(timestamp) {
  const [hours, minutes, seconds] = timestamp.replace(",", ".").split(":").map(Number);
  return hours * 3600 + minutes * 60 + seconds;
}

// Parses a WEBVTT document into [{ start, end, text }] (seconds), for use by
// the TV2 network-layer subtitle injector, which needs numeric cue timing
// rather than the VTT/SRT text formats the download feature works with.
function parseVttToCues(vttText) {
  return parseVttCueBlocks(vttText).map(cue => ({
    start: vttTimestampToSeconds(cue.start),
    end: vttTimestampToSeconds(cue.end),
    text: cue.textLines.join("\n")
  }));
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function startLooking() {
  const tab = await getActiveTab();
  debug("START_LOOKING active tab", { id: tab?.id, url: tab?.url });

  if (typeof tab?.id !== "number") {
    warn("cannot start looking because there is no active tab");
    return { state: "error", error: "No active tab found." };
  }

  // Without the "tabs" permission, tab.url is only visible for sites covered
  // by host_permissions (DR / TV2), so a missing URL means "some other site".
  if (!tab.url || !isSupportedPageUrl(tab.url)) {
    warn("active tab is not a supported page", tab.url);
    const status = {
      state: "error",
      error: "Open a DR TV episode (dr.dk/drtv/) or a TV2 Play episode (play.tv2.dk/afspil/).",
      pageUrl: tab.url || ""
    };
    await setStatus(tab.id, status);
    return status;
  }

  const existing = await getStatus(tab.id);
  // "found"/"running" without an in-memory lock means the service worker was
  // restarted mid-extraction. Restart it from the URL it had found: TV2 only
  // requests its manifest once per page load, so waiting for a new request
  // would leave the popup looking forever.
  const isStaleInProgress = ["found", "running"].includes(existing.state) && !activeDownloadsByTab.get(tab.id);
  if (isStaleInProgress && existing.candidateUrl && isSamePage(existing.pageUrl, tab.url)) {
    debug("restarting extraction interrupted by a service-worker restart", existing);
    return rerunFromCandidate(tab.id, tab.url, existing);
  }
  const isReusable = ["looking", "found", "running", "ready", "downloaded"].includes(existing.state) ||
    (existing.state === "error" && existing.candidateUrl);
  if (isReusable && !isStaleInProgress && isSamePage(existing.pageUrl, tab.url)) {
    debug("reusing existing status", existing);
    return existing;
  }

  supersedeRunForOtherPage(tab.id, tab.url);
  const status = {
    state: "looking",
    startedAt: new Date().toISOString(),
    pageUrl: tab.url,
    candidateUrl: null,
    generationCandidateUrl: null,
    candidateSource: null,
    candidateAt: null,
    baseUrl: null,
    startSegmentNumber: FIRST_SEGMENT_NUMBER,
    segmentPrefix: null,
    segmentSuffix: "",
    firstSeenSegmentNumber: null,
    segmentCount: 0,
    lastTriedUrl: null,
    filename: makeFileName(tab.url),
    srtFilename: makeFileName(tab.url, "srt"),
    hasFiles: false,
    error: null
  };
  await clearTabState(tab.id);
  await setStatus(tab.id, status);
  debug("now watching tab for subtitle segment requests", { tabId: tab.id, pageUrl: tab.url });
  return status;
}

async function downloadSequentialSegments({
  tabId,
  pageUrl,
  segmentPrefix,
  segmentSuffix = "",
  candidateUrl,
  generationCandidateUrl,
  candidateSource,
  firstSeenSegmentNumber
}) {
  supersedeRunForOtherPage(tabId, pageUrl);
  if (activeDownloadsByTab.get(tabId)) {
    debug("download already running for tab", tabId);
    return;
  }

  debug("starting sequential subtitle download", {
    tabId,
    pageUrl,
    baseUrl: segmentPrefix,
    segmentSuffix
  });
  const run = startRun(tabId, pageUrl);

  const status = {
    state: "running",
    startedAt: new Date().toISOString(),
    pageUrl,
    candidateUrl,
    generationCandidateUrl,
    candidateSource,
    candidateAt: new Date().toISOString(),
    baseUrl: segmentPrefix,
    startSegmentNumber: FIRST_SEGMENT_NUMBER,
    segmentPrefix,
    segmentSuffix,
    firstSeenSegmentNumber,
    segmentCount: 0,
    lastTriedUrl: null,
    filename: makeFileName(pageUrl),
    srtFilename: makeFileName(pageUrl, "srt"),
    hasFiles: false,
    error: null
  };
  await setStatus(tabId, status);

  try {
    const parts = [];
    const seenCueKeys = new Set();
    let segmentsFetched = 0;

    for (let n = FIRST_SEGMENT_NUMBER; ; n += 1) {
      const segmentUrl = makeSegmentUrl(segmentPrefix, n, segmentSuffix);
      status.lastTriedUrl = segmentUrl;
      await setRunStatus(tabId, run, status);
      debug("fetching segment", { tabId, segmentNumber: n, segmentUrl });

      const result = await fetchSegmentWithRetry(segmentUrl);
      if (result.end !== undefined) {
        if (segmentsFetched > 0) {
          await confirmEndOfSegments(result.end, makeSegmentUrl(segmentPrefix, n - 1, segmentSuffix));
        }
        status.stopStatus = result.end;
        status.stoppedAtUrl = segmentUrl;
        await setRunStatus(tabId, run, status);
        debug("stopping segment fetch: past the last segment", {
          tabId,
          segmentNumber: n,
          status: result.end,
          segmentUrl
        });
        break;
      }

      const isFirstSegment = segmentsFetched === 0;
      segmentsFetched += 1;
      const segmentText = dropRepeatedCues(normalizeVttSegment(result.text, isFirstSegment), seenCueKeys);
      if (segmentText) parts.push(segmentText);
      status.segmentCount = segmentsFetched;
      await setRunStatus(tabId, run, status);
    }

    if (segmentsFetched === 0) throw new Error("No subtitle segments returned HTTP 200.");

    const finalVtt = parts.join("\n\n") + "\n";
    const finalSrt = convertVttToSrt(finalVtt);
    await nameFilesAfterEpisode(tabId, status);
    await setRunFiles(tabId, run, finalVtt, finalSrt);
    status.state = "ready";
    status.finishedAt = new Date().toISOString();
    status.hasFiles = true;
    await setRunStatus(tabId, run, status);
    debug("subtitle file ready", {
      tabId,
      segmentCount: status.segmentCount,
      filename: status.filename,
      srtFilename: status.srtFilename
    });
  } catch (error) {
    if (error instanceof SupersededRunError) {
      debug("dropping result of superseded DR download", { tabId, pageUrl });
      return;
    }
    status.state = "error";
    status.error = error?.message || String(error);
    await setRunStatus(tabId, run, status).catch(() => {});
    warn("subtitle download failed", error);
  } finally {
    endRun(tabId, run);
    debug("download lock cleared", tabId);
  }
}

async function startDownloadFromSubtitleUrl(tabId, pageUrl, subtitleUrl, candidateSource = "unknown") {
  supersedeRunForOtherPage(tabId, pageUrl);
  let currentStatus = await getStatus(tabId);
  if (currentStatus.pageUrl && !isSamePage(currentStatus.pageUrl, pageUrl)) {
    debug("resetting stale tab status for new page URL", {
      tabId,
      previousPageUrl: currentStatus.pageUrl,
      pageUrl
    });
    currentStatus = { state: "idle" };
  }

  debug("subtitle URL candidate received", {
    tabId,
    state: currentStatus.state,
    subtitleUrl
  });

  if (!["idle", "looking", "found", "running"].includes(currentStatus.state)) {
    debug("ignoring subtitle URL because tab is not available for capture", {
      tabId,
      state: currentStatus.state
    });
    return currentStatus;
  }

  if (currentStatus.state === "running" && activeDownloadsByTab.get(tabId)) {
    debug("ignoring duplicate subtitle URL while download is running", {
      tabId,
      subtitleUrl
    });
    return currentStatus;
  }

  const generationSubtitleUrl = normalizeSubtitleTrackUrl(subtitleUrl);
  if (generationSubtitleUrl !== subtitleUrl) {
    debug("subtitle URL track replaced for generation", {
      from: SUBTITLE_TRACK_FROM,
      to: SUBTITLE_TRACK_TO,
      originalUrl: subtitleUrl,
      generationSubtitleUrl
    });
  }

  const segmentInfo = getSegmentInfo(generationSubtitleUrl);
  if (!segmentInfo) {
    debug("candidate did not match segment_<number>.vtt pattern", generationSubtitleUrl);
    return currentStatus;
  }

  debug("matched subtitle segment URL", segmentInfo);
  debug("generation will use base URL and start from segment_0.vtt", {
    tabId,
    baseUrl: segmentInfo.baseUrl,
    candidateSegmentNumber: segmentInfo.firstSeenSegmentNumber,
    startSegmentNumber: FIRST_SEGMENT_NUMBER
  });

  const foundStatus = {
    ...currentStatus,
    state: "found",
    pageUrl,
    candidateUrl: subtitleUrl,
    generationCandidateUrl: generationSubtitleUrl,
    candidateSource,
    candidateAt: new Date().toISOString(),
    baseUrl: segmentInfo.baseUrl,
    startSegmentNumber: FIRST_SEGMENT_NUMBER,
    segmentPrefix: segmentInfo.segmentPrefix,
    segmentSuffix: segmentInfo.segmentSuffix,
    firstSeenSegmentNumber: segmentInfo.firstSeenSegmentNumber,
    filename: currentStatus.filename || makeFileName(pageUrl),
    srtFilename: currentStatus.srtFilename || makeFileName(pageUrl, "srt"),
    error: null
  };
  await setStatus(tabId, foundStatus);

  await downloadSequentialSegments({
    tabId,
    pageUrl,
    segmentPrefix: segmentInfo.baseUrl,
    segmentSuffix: segmentInfo.segmentSuffix,
    candidateUrl: subtitleUrl,
    generationCandidateUrl: generationSubtitleUrl,
    candidateSource,
    firstSeenSegmentNumber: segmentInfo.firstSeenSegmentNumber
  });

  return getStatus(tabId);
}

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["DOM_PARSER"],
      justification: "Parse the TV2 Play MPEG-DASH manifest and TTML subtitle XML."
    });
  }

  try {
    await creatingOffscreen;
  } catch (error) {
    // A concurrent request may have created it first; ignore that specific race.
    if (!/single offscreen document/i.test(String(error?.message || error))) throw error;
  } finally {
    creatingOffscreen = null;
  }
}

async function startTv2Extraction(tabId, pageUrl, mpdUrl) {
  supersedeRunForOtherPage(tabId, pageUrl);
  let currentStatus = await getStatus(tabId);
  if (currentStatus.pageUrl && !isSamePage(currentStatus.pageUrl, pageUrl)) {
    debug("resetting stale tab status for new TV2 page URL", {
      tabId,
      previousPageUrl: currentStatus.pageUrl,
      pageUrl
    });
    currentStatus = { state: "idle" };
  }

  // "running" is only accepted when no extraction actually holds the lock, i.e.
  // the service worker was restarted mid-run and left a stale status behind.
  const isStaleRunning = currentStatus.state === "running" && !activeDownloadsByTab.get(tabId);
  if (!["idle", "looking", "found"].includes(currentStatus.state) && !isStaleRunning) {
    debug("ignoring TV2 manifest because tab is not available for capture", {
      tabId,
      state: currentStatus.state
    });
    return currentStatus;
  }

  if (activeDownloadsByTab.get(tabId)) {
    debug("TV2 extraction already running for tab", tabId);
    return currentStatus;
  }

  debug("starting TV2 DASH subtitle extraction", { tabId, pageUrl, mpdUrl });
  const run = startRun(tabId, pageUrl);

  const status = {
    state: "running",
    startedAt: new Date().toISOString(),
    pageUrl,
    candidateUrl: mpdUrl,
    generationCandidateUrl: mpdUrl,
    candidateSource: "tv2-mpd",
    candidateAt: new Date().toISOString(),
    baseUrl: mpdUrl,
    mpdUrl,
    segmentCount: 0,
    lastTriedUrl: mpdUrl,
    filename: makeFileName(pageUrl),
    srtFilename: makeFileName(pageUrl, "srt"),
    hasFiles: false,
    error: null
  };
  await setStatus(tabId, status);

  try {
    await ensureOffscreenDocument();

    const result = await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "TV2_EXTRACT",
      mpdUrl,
      language: "da",
      tabId
    });

    if (!result?.ok) throw new Error(result?.error || "TV2 subtitle extraction failed.");

    const finalVtt = result.vtt;
    const finalSrt = convertVttToSrt(finalVtt);

    await nameFilesAfterEpisode(tabId, status);
    await setRunFiles(tabId, run, finalVtt, finalSrt);
    status.state = "ready";
    status.finishedAt = new Date().toISOString();
    status.segmentCount = result.cueCount || 0;
    status.hasFiles = true;
    await setRunStatus(tabId, run, status);
    debug("TV2 subtitle file ready", {
      tabId,
      cueCount: status.segmentCount,
      filename: status.filename,
      srtFilename: status.srtFilename
    });
  } catch (error) {
    if (error instanceof SupersededRunError) {
      debug("dropping result of superseded TV2 extraction", { tabId, pageUrl });
      return getStatus(tabId);
    }
    status.state = "error";
    status.error = error?.message || String(error);
    await setRunStatus(tabId, run, status).catch(() => {});
    warn("TV2 subtitle extraction failed", error);
  } finally {
    endRun(tabId, run);
    debug("TV2 download lock cleared", tabId);
  }

  return getStatus(tabId);
}

// Routes a captured resource URL to the right extractor based on the page it
// came from: DR TV stitches sequential .vtt segments; TV2 Play parses a DASH MPD.
async function routeCandidateUrl(tabId, pageUrl, url, source) {
  if (isTv2EpisodeUrl(pageUrl)) {
    if (TV2_MPD_RE.test(url)) return startTv2Extraction(tabId, pageUrl, url);
    return getStatus(tabId);
  }

  if (isDrTvEpisodeUrl(pageUrl)) {
    return startDownloadFromSubtitleUrl(tabId, pageUrl, url, source);
  }

  return getStatus(tabId);
}

// Starts an extraction again from the subtitle URL / manifest an earlier
// attempt found, without reloading the page. Responds at once with a
// "looking" status; the popup's polling shows the progress from there.
async function rerunFromCandidate(tabId, pageUrl, previous) {
  const lookingStatus = {
    state: "looking",
    startedAt: new Date().toISOString(),
    pageUrl,
    filename: previous.filename,
    srtFilename: previous.srtFilename,
    hasFiles: false,
    error: null
  };
  await clearTabState(tabId);
  await setStatus(tabId, lookingStatus);

  routeCandidateUrl(tabId, pageUrl, previous.candidateUrl, previous.candidateSource || "retry")
    .catch(error => warn("rerun failed", error));
  return lookingStatus;
}

async function retryExtraction() {
  const tab = await getActiveTab();
  if (typeof tab?.id !== "number") return { state: "error", error: "No active tab found." };

  const status = await getStatus(tab.id);
  const canRetry = status.state === "error" && status.candidateUrl &&
    isSamePage(status.pageUrl, tab.url) && !activeDownloadsByTab.get(tab.id);
  if (!canRetry) {
    debug("nothing to retry", status);
    return status;
  }

  debug("retrying extraction", { tabId: tab.id, candidateUrl: status.candidateUrl });
  return rerunFromCandidate(tab.id, tab.url, status);
}

async function triggerDownload(format = "vtt") {
  const tab = await getActiveTab();
  const isSrt = format === "srt";
  debug("DOWNLOAD_READY_FILE active tab", { id: tab?.id, url: tab?.url, format });

  if (typeof tab?.id !== "number") {
    warn("cannot trigger download because there is no active tab");
    return { state: "error", error: "No active tab found." };
  }

  const status = await getStatus(tab.id);
  // TV2's episode heading is part of the player overlay, which may not have
  // been on the page (or not yet showing this episode) when the file was
  // finished; ask again now. Uploaded
  // files (no candidate URL) keep the uploaded file's name.
  if (status.candidateUrl) {
    await nameFilesAfterEpisode(tab.id, status);
  }
  const files = status.hasFiles ? await getFiles(tab.id) : null;
  let text = isSrt ? files?.srt : files?.vtt;
  if (typeof files?.vtt === "string" && await getDialogueOnlySetting()) {
    const dialogueVtt = removeSoundDescriptions(files.vtt);
    text = isSrt ? convertVttToSrt(dialogueVtt) : dialogueVtt;
  }
  const filename = isSrt
    ? status.srtFilename || makeFileName(status.pageUrl, "srt")
    : status.filename || makeFileName(status.pageUrl);

  if (!["ready", "downloaded"].includes(status.state) || typeof text !== "string") {
    warn("download requested before subtitle file was ready", status);
    return { ...status, error: `The ${format.toUpperCase()} subtitle file is not ready yet.` };
  }

  await chrome.downloads.download({
    url: textToDataUrl(text, isSrt ? "application/x-subrip" : "text/vtt"),
    filename,
    saveAs: true
  });
  debug("browser download prompt opened", { tabId: tab.id, filename, format });

  const downloadedStatus = {
    ...status,
    state: "downloaded",
    downloadedAt: new Date().toISOString(),
    lastDownloadedFormat: format
  };
  await setStatus(tab.id, downloadedStatus);
  return downloadedStatus;
}


chrome.tabs.onRemoved.addListener(tabId => {
  activeDownloadsByTab.delete(tabId);
  clearTabState(tabId)
    .catch(error => warn("failed to clear status for closed tab", error));
});

chrome.webRequest.onBeforeRequest.addListener(
  details => {
    void (async () => {
      if (details.tabId < 0) return;
      if (!isDrSubtitleHost(details.url)) return;

      debug("webRequest observed", {
        tabId: details.tabId,
        url: details.url
      });

      const tab = await chrome.tabs.get(details.tabId).catch(() => null);
      if (!tab?.url || !isDrTvEpisodeUrl(tab.url)) {
        debug("webRequest ignored because tab is not a DR TV page", {
          tabId: details.tabId,
          pageUrl: tab?.url
        });
        return;
      }

      await startDownloadFromSubtitleUrl(details.tabId, tab.url, details.url, "webRequest");
    })().catch(error => warn("webRequest handler failed", error));
  },
  { urls: [DR_SUBTITLE_REQUEST_FILTER] }
);

// TV2 Play: watch for the DASH manifest (single.mpd) request on afspil pages.
chrome.webRequest.onBeforeRequest.addListener(
  details => {
    void (async () => {
      if (details.tabId < 0) return;
      if (!TV2_MPD_RE.test(details.url)) return;

      const tab = await chrome.tabs.get(details.tabId).catch(() => null);
      if (!tab?.url || !isTv2EpisodeUrl(tab.url)) return;

      debug("TV2 manifest observed", { tabId: details.tabId, url: details.url });
      await startTv2Extraction(details.tabId, tab.url, details.url);
    })().catch(error => warn("TV2 webRequest handler failed", error));
  },
  { urls: ["*://*.akamaized.net/*"] }
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === "offscreen") return false;
  (async () => {
    debug("message received", {
      type: message?.type,
      senderTabId: sender.tab?.id,
      senderUrl: sender.tab?.url
    });

    if (message?.type === "START_LOOKING") {
      sendResponse(await startLooking());
      return;
    }

    // Sent by subtitle-bridge.js when a new document starts in a tab's top
    // frame, i.e. a real page load or reload. That starts the tab over, so
    // forget the previous result/error. (tabs.onUpdated "loading" is not used
    // for this: Chrome also fires it for iframe loads and history.pushState,
    // which wiped finished subtitle files mid-playback.)
    if (message?.type === "PAGE_LOADED") {
      const tabId = sender.tab?.id;
      if (typeof tabId === "number" && sender.frameId === 0) {
        supersedeRun(tabId);
        await clearTabState(tabId);
        debug("status cleared for newly loaded page", tabId);
      }
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "SUBTITLE_HIT") {
      const tabId = sender.tab?.id;
      const pageUrl = sender.tab?.url;
      if (typeof tabId !== "number" || !pageUrl || !isSupportedPageUrl(pageUrl)) {
        debug("SUBTITLE_HIT ignored because sender is not a supported tab", {
          tabId,
          pageUrl
        });
        sendResponse({ state: "ignored" });
        return;
      }

      sendResponse(await routeCandidateUrl(
        tabId,
        pageUrl,
        message.hit.url,
        message.hit.source || "content-script"
      ));
      return;
    }

    if (message?.type === "TV2_PROGRESS") {
      const { tabId, done, total } = message; // message.mpdUrl: which extraction
      if (typeof tabId === "number") {
        const status = await getStatus(tabId);
        if (status.state === "running" && (!message.mpdUrl || status.mpdUrl === message.mpdUrl)) {
          status.segmentCount = done;
          status.segmentTotal = total;
          await setStatus(tabId, status);
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "GET_STATUS") {
      const tab = await getActiveTab();
      if (typeof tab?.id !== "number") {
        sendResponse({ state: "unknown" });
        return;
      }
      sendResponse(await getStatus(tab.id));
      return;
    }

    if (message?.type === "RETRY_EXTRACTION") {
      sendResponse(await retryExtraction());
      return;
    }

    if (message?.type === "DOWNLOAD_READY_FILE") {
      sendResponse(await triggerDownload(message.format || "vtt"));
      return;
    }

    if (message?.type === "UPLOAD_SUBTITLE_FILE") {
      const tab = await getActiveTab();
      if (typeof tab?.id !== "number") {
        sendResponse({ state: "error", error: "No active tab found." });
        return;
      }

      const { content, format, filename } = message;
      try {
        let vttContent, srtContent;
        if (format === "srt") {
          vttContent = convertSrtToVtt(content);
          srtContent = content;
        } else {
          vttContent = content;
          srtContent = convertVttToSrt(content);
        }

        const baseName = filename.replace(/\.(vtt|srt)$/i, "");
        await setFiles(tab.id, vttContent, srtContent);
        const status = {
          state: "ready",
          pageUrl: tab.url || "",
          filename: `${baseName}.vtt`,
          srtFilename: `${baseName}.srt`,
          hasFiles: true,
          error: null
        };
        await setStatus(tab.id, status);

        if (isTv2EpisodeUrl(tab.url || "")) {
          const cues = parseVttToCues(vttContent);
          debug("sending custom cues to TV2 subtitle injector", { tabId: tab.id, count: cues.length });
          chrome.tabs.sendMessage(tab.id, { type: "TV2_INJECT_SUBTITLES", cues, label: baseName })
            .catch(e => debug("TV2_INJECT_SUBTITLES send failed (content script may not be present)", e.message));
        } else {
          chrome.tabs.sendMessage(tab.id, { type: "INJECT_TRACK", vttContent, label: baseName })
            .catch(e => debug("INJECT_TRACK send failed (content script may not be present)", e.message));
        }

        sendResponse(status);
      } catch (error) {
        sendResponse({ state: "error", error: error?.message || "Failed to process subtitle file." });
      }
      return;
    }

    sendResponse({ state: "ignored" });
  })().catch(error => {
    warn("message handler failed", error);
    sendResponse({ state: "error", error: error?.message || String(error) });
  });

  return true;
});

debug("service worker loaded", {
  drSubtitleHost: String(DR_SUBTITLE_HOST_RE),
  drSubtitleRequestFilter: DR_SUBTITLE_REQUEST_FILTER,
  drPagePathPrefixes: DR_PAGE_PATH_PREFIXES,
  tv2PagePathPrefix: TV2_PAGE_PATH_PREFIX
});
