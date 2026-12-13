const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers");

// Objects created inside the vm context have that realm's prototypes, which
// deepStrictEqual would reject; compare plain JSON copies instead.
const plain = value => JSON.parse(JSON.stringify(value));

const DR_PAGE = "https://www.dr.dk/drtv/episode/test_123";
const SEGMENT_PREFIX = "https://drod22a.akamaized.net/a/subtitles/Foreign_HardOfHearing-x/segment_";

function vttSegment(...cues) {
  return `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n${cues.join("\n\n")}\n`;
}

const SEGMENTS = {
  0: vttSegment("00:00:01.000 --> 00:00:03.000\nHej", "00:00:09.000 --> 00:00:11.000\nKryds grænse"),
  1: vttSegment("00:00:09.000 --> 00:00:11.000\nKryds grænse", "00:00:12.000 --> 00:00:13.000\nFarvel")
};

// plan(segmentNumber, attempt) -> HTTP status, or an Error to throw.
function stubSegments(env, plan) {
  const calls = {};
  env.fetch = async url => {
    const n = Number(url.match(/segment_(\d+)\.vtt/)[1]);
    calls[n] = (calls[n] || 0) + 1;
    const outcome = plan(n, calls[n]);
    if (outcome instanceof Error) throw outcome;
    return { status: outcome, text: async () => SEGMENTS[n] };
  };
  return calls;
}

async function runDrDownload(env) {
  await env.bg.downloadSequentialSegments({
    tabId: 1,
    pageUrl: DR_PAGE,
    segmentPrefix: SEGMENT_PREFIX,
    firstSeenSegmentNumber: 0
  });
  return env.bg.getStatus(1);
}

describe("DR subtitle host matching", () => {
  test("accepts drod*.akamaized.net over https", () => {
    const { bg } = loadBackground();
    assert.equal(bg.isDrSubtitleHost("https://drod22a.akamaized.net/x/segment_0.vtt"), true);
    assert.equal(bg.isDrSubtitleHost("https://drod05c.akamaized.net/x/segment_0.vtt"), true);
  });

  test("rejects look-alike hosts and plain http", () => {
    const { bg } = loadBackground();
    assert.equal(bg.isDrSubtitleHost("https://drod.example.com/segment_0.vtt"), false);
    assert.equal(bg.isDrSubtitleHost("https://example.net/drod22a.akamaized.net/segment_0.vtt"), false);
    assert.equal(bg.isDrSubtitleHost("http://drod22a.akamaized.net/segment_0.vtt"), false);
    assert.equal(bg.isDrSubtitleHost("not a url"), false);
  });
});

describe("DR sequential segment download", () => {
  test("stitches segments, drops cues repeated across boundaries, stops on 404", async () => {
    const env = loadBackground();
    const calls = stubSegments(env, n => (n < 2 ? 200 : 404));
    const status = await runDrDownload(env);

    assert.equal(status.state, "ready");
    assert.equal(status.segmentCount, 2);
    assert.deepEqual(plain(calls), { 0: 1, 1: 1, 2: 1 });

    const { vtt } = env.store["files:1"];
    assert.equal((vtt.match(/Kryds grænse/g) || []).length, 1);
    assert.match(vtt, /^WEBVTT\nX-TIMESTAMP-MAP/);
    assert.match(vtt, /00:00:12\.000 --> 00:00:13\.000\nFarvel/);
  });

  test("treats 403 as the end of the segment list", async () => {
    const env = loadBackground();
    stubSegments(env, n => (n < 2 ? 200 : 403));
    assert.equal((await runDrDownload(env)).state, "ready");
  });

  test("retries a transient 503", async () => {
    const env = loadBackground();
    const calls = stubSegments(env, (n, attempt) => (n === 1 && attempt === 1 ? 503 : n < 2 ? 200 : 404));
    const status = await runDrDownload(env);
    assert.equal(status.state, "ready");
    assert.equal(calls[1], 2);
  });

  test("retries network errors", async () => {
    const env = loadBackground();
    const calls = stubSegments(env, (n, attempt) =>
      n === 0 && attempt < 3 ? new TypeError("Failed to fetch") : n < 2 ? 200 : 404);
    assert.equal((await runDrDownload(env)).state, "ready");
    assert.equal(calls[0], 3);
  });

  test("fails instead of producing a truncated file when a segment keeps failing", async () => {
    const env = loadBackground();
    const calls = stubSegments(env, n => (n === 1 ? 503 : n < 2 ? 200 : 404));
    const status = await runDrDownload(env);
    assert.equal(status.state, "error");
    assert.match(status.error, /after 3 attempts \(HTTP 503\)/);
    assert.equal(calls[1], 3);
    assert.equal(calls[2], undefined);
    assert.equal(env.store["files:1"], undefined);
  });
});

describe("status and file storage", () => {
  test("keeps subtitle text out of the polled status and builds the data URL on download", async () => {
    const env = loadBackground();
    stubSegments(env, n => (n < 2 ? 200 : 404));
    await runDrDownload(env);

    const status = env.store["status:1"];
    assert.equal(status.hasFiles, true);
    assert.ok(!JSON.stringify(status).includes("Farvel"), "status must not carry subtitle text");

    const result = await env.bg.triggerDownload("srt");
    assert.equal(result.state, "downloaded");
    assert.equal(env.downloads.length, 1);
    assert.equal(env.downloads[0].filename, "test_123.srt");
    const srt = decodeURIComponent(env.downloads[0].url.replace(/^data:application\/x-subrip;charset=utf-8,/, ""));
    assert.match(srt, /^1\n00:00:01,000 --> 00:00:03,000\nHej\n\n2\n/);
  });

  test("refuses to download before files exist", async () => {
    const env = loadBackground();
    const result = await env.bg.triggerDownload("vtt");
    assert.match(result.error, /not ready yet/);
    assert.equal(env.downloads.length, 0);
  });

  // Delivers a runtime message as if sent from tab 1 and resolves with the reply.
  function sendFromTab(env, message, sender = { tab: { id: 1, url: DR_PAGE }, frameId: 0 }) {
    return new Promise(resolve => env.listeners["runtime.onMessage"](message, sender, resolve));
  }

  test("clears status and files when a new page loads in the tab or it closes", async () => {
    const env = loadBackground();
    stubSegments(env, n => (n < 2 ? 200 : 404));
    await runDrDownload(env);
    assert.ok(env.store["status:1"] && env.store["files:1"]);

    await sendFromTab(env, { type: "PAGE_LOADED" });
    assert.equal(env.store["status:1"], undefined);
    assert.equal(env.store["files:1"], undefined);

    env.store["status:2"] = { state: "ready" };
    env.listeners["tabs.onRemoved"](2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.store["status:2"], undefined);
  });

  test("keeps the finished file when an iframe loads", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "ready", pageUrl: DR_PAGE, hasFiles: true };
    await sendFromTab(env, { type: "PAGE_LOADED" }, { tab: { id: 1, url: DR_PAGE }, frameId: 7 });
    assert.equal(env.store["status:1"].state, "ready");
  });

  test("reopening the popup keeps the file when only the query or hash changed", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "ready", pageUrl: DR_PAGE, hasFiles: true };
    env.store["files:1"] = { vtt: "WEBVTT\n", srt: "" };
    env.activeTab = { id: 1, url: `${DR_PAGE}?t=120#player` };

    const status = await env.bg.startLooking();
    assert.equal(status.state, "ready");
    assert.ok(env.store["files:1"]);
  });

  test("reopening the popup on a different episode starts over", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "ready", pageUrl: DR_PAGE, hasFiles: true };
    env.store["files:1"] = { vtt: "WEBVTT\n", srt: "" };
    env.activeTab = { id: 1, url: "https://www.dr.dk/drtv/episode/other_456" };

    const status = await env.bg.startLooking();
    assert.equal(status.state, "looking");
    assert.equal(env.store["files:1"], undefined);
  });
});

describe("TV2 extraction status handling", () => {
  const TV2_PAGE = "https://play.tv2.dk/afspil/test";
  const MPD = "https://cdn.akamaized.net/v/single.mpd";

  test("restarts after a stale 'running' status left by a service-worker restart", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "running", pageUrl: TV2_PAGE };
    env.offscreenReply = async () => ({ ok: true, vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n", cueCount: 1 });

    const status = await env.bg.startTv2Extraction(1, TV2_PAGE, MPD);
    assert.equal(status.state, "ready");
    assert.equal(env.store["files:1"].srt, "1\n00:00:01,000 --> 00:00:02,000\nHej\n");
  });

  test("does not restart a finished extraction for the same page", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "ready", pageUrl: TV2_PAGE, hasFiles: true };
    let called = false;
    env.offscreenReply = async () => { called = true; return { ok: true, vtt: "WEBVTT\n" }; };

    const status = await env.bg.startTv2Extraction(1, TV2_PAGE, MPD);
    assert.equal(status.state, "ready");
    assert.equal(called, false);
  });
});

describe("subtitle format conversion", () => {
  test("VTT to SRT strips styling but keeps i/b/u, skips NOTE/STYLE blocks", () => {
    const { bg } = loadBackground();
    const vtt = "﻿WEBVTT\r\n\r\nNOTE hi\n\nSTYLE\n::cue{}\n\n" +
      "1\n02:03.250 --> 02:04.000 align:start\n<c.yellow>Hej</c> <i>du</i>&nbsp;\n\n" +
      "00:00:05.000 --> 00:00:06.000\n<v Bob>   \n";
    assert.equal(bg.convertVttToSrt(vtt), "1\n00:02:03,250 --> 00:02:04,000\nHej <i>du</i>\n");
  });

  test("SRT to VTT", () => {
    const { bg } = loadBackground();
    const srt = "1\r\n00:00:01,000 --> 00:00:02,500\r\nÆble\r\n\r\n2\r\n00:01:00,000 --> 00:01:01,000\r\nTo\r\nlinjer\r\n";
    assert.equal(
      bg.convertSrtToVtt(srt),
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nÆble\n\n00:01:00.000 --> 00:01:01.000\nTo\nlinjer\n"
    );
  });

  test("VTT to numeric cues for the TV2 injector", () => {
    const { bg } = loadBackground();
    const cues = bg.parseVttToCues("WEBVTT\n\n01:00:01.500 --> 01:00:03.000\nA\nB\n");
    assert.deepEqual(plain(cues), [{ start: 3601.5, end: 3603, text: "A\nB" }]);
  });
});

describe("episode file names", () => {
  test("cleans DR and TV2 page titles into file names", () => {
    const { bg } = loadBackground();
    assert.equal(
      bg.cleanEpisodeTitle("Dragehjerter - dating i nye roller: Sæson 1 – Jeg elsker den energi, hun har | DRTV"),
      "Dragehjerter - dating i nye roller - Sæson 1 – Jeg elsker den energi, hun har"
    );
    assert.equal(bg.cleanEpisodeTitle("DRTV - Borgen: Afsnit 3"), "Borgen - Afsnit 3");
    assert.equal(bg.cleanEpisodeTitle("Badehotellet | TV 2 Play"), "Badehotellet");
    assert.equal(bg.cleanEpisodeTitle('What? "Now" / here*'), "What Now here");
    assert.equal(bg.cleanEpisodeTitle("...Hidden."), "Hidden");
  });

  test("ignores empty and front-page titles", () => {
    const { bg } = loadBackground();
    assert.equal(bg.cleanEpisodeTitle(""), null);
    assert.equal(bg.cleanEpisodeTitle("DRTV - Stream TV online her | DRTV"), null);
    assert.equal(bg.cleanEpisodeTitle("TV 2 Play - Serier, nyheder og underholdning"), null);
    assert.equal(bg.cleanEpisodeTitle("TV 2 Play"), null);
  });

  test("a finished DR download is named after the episode", async () => {
    const env = loadBackground();
    env.pageTitle = { title: "Borgen: Sæson 2 – Afsnit 3 | DRTV", ogTitle: "" };
    stubSegments(env, n => (n < 2 ? 200 : 404));
    const status = await runDrDownload(env);
    assert.equal(status.srtFilename, "Borgen - Sæson 2 – Afsnit 3.srt");
    assert.equal(status.filename, "Borgen - Sæson 2 – Afsnit 3.vtt");
  });

  test("TV2 files are named from the player heading with a season/episode code", () => {
    const { bg } = loadBackground();
    const name = player => bg.tv2PlayerEpisodeName(player);
    assert.equal(
      name({ heading: "The Julekalender: 9. december", episodeLabel: "Sæson 1, Episode 9" }),
      "The Julekalender - 9. december - S01E09"
    );
    assert.equal(
      name({ heading: "Fede tider - igen: Afsnit 12", episodeLabel: "Sæson 3, Episode 12" }),
      "Fede tider - igen - Afsnit 12 - S03E12"
    );
    assert.equal(name({ heading: "Badehotellet", episodeLabel: "Sæson 10, Episode 1" }), "Badehotellet - S10E01");
    assert.equal(name({ heading: "En film: Del 2", episodeLabel: null }), "En film - Del 2");
    assert.equal(name(null), null);
  });

  test("a TV2 download prefers the player heading over the page title", async () => {
    const env = loadBackground();
    const TV2_PAGE = "https://play.tv2.dk/afspil/test";
    env.activeTab = { id: 1, url: TV2_PAGE };
    env.pageTitle = {
      title: "TV 2 Play - Serier, nyheder og underholdning",
      player: { heading: "The Julekalender: 9. december", episodeLabel: "Sæson 1, Episode 9" }
    };
    env.offscreenReply = async () => ({ ok: true, vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n", cueCount: 1 });
    const status = await env.bg.startTv2Extraction(1, TV2_PAGE, "https://cdn.akamaized.net/v/single.mpd");
    assert.equal(status.srtFilename, "The Julekalender - 9. december - S01E09.srt");
  });

  test("names the file at download time if the heading was missing when it finished", async () => {
    const env = loadBackground();
    const TV2_PAGE = "https://play.tv2.dk/afspil/test";
    env.activeTab = { id: 1, url: TV2_PAGE };
    env.offscreenReply = async () => ({ ok: true, vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n", cueCount: 1 });
    const status = await env.bg.startTv2Extraction(1, TV2_PAGE, "https://cdn.akamaized.net/v/single.mpd");
    assert.equal(status.srtFilename, "test.srt");

    env.pageTitle = { title: "", player: { heading: "The Julekalender: 9. december", episodeLabel: "Sæson 1, Episode 9" } };
    await env.bg.triggerDownload("srt");
    assert.equal(env.downloads.at(-1).filename, "The Julekalender - 9. december - S01E09.srt");
    assert.equal((await env.bg.getStatus(1)).srtFilename, "The Julekalender - 9. december - S01E09.srt");
  });

  test("a player name is not replaced by a page-title name, but is refreshed by a newer player name", async () => {
    const env = loadBackground();
    const TV2_PAGE = "https://play.tv2.dk/afspil/test";
    env.activeTab = { id: 1, url: TV2_PAGE };
    env.store["status:1"] = {
      state: "ready", pageUrl: TV2_PAGE, hasFiles: true, candidateUrl: "https://x/single.mpd",
      srtFilename: "Show - S01E01.srt", nameSource: "player"
    };
    env.store["files:1"] = { vtt: "WEBVTT\n", srt: "" };

    env.pageTitle = { title: "Show | TV 2 Play", player: null };
    await env.bg.triggerDownload("srt");
    assert.equal(env.downloads.at(-1).filename, "Show - S01E01.srt");

    env.pageTitle = { title: "", player: { heading: "Show", episodeLabel: "Sæson 1, Episode 9" } };
    await env.bg.triggerDownload("srt");
    assert.equal(env.downloads.at(-1).filename, "Show - S01E09.srt");
  });

  test("uploaded files keep the uploaded name", async () => {
    const env = loadBackground();
    env.pageTitle = { title: "Borgen | DRTV" };
    env.store["status:1"] = { state: "ready", pageUrl: DR_PAGE, hasFiles: true, srtFilename: "mine.srt" };
    env.store["files:1"] = { vtt: "WEBVTT\n", srt: "" };
    await env.bg.triggerDownload("srt");
    assert.equal(env.downloads.at(-1).filename, "mine.srt");
  });

  test("falls back to the URL slug when the page cannot be asked", async () => {
    const env = loadBackground();
    stubSegments(env, n => (n < 2 ? 200 : 404));
    const status = await runDrDownload(env);
    assert.equal(status.srtFilename, "test_123.srt");
  });
});

describe("toolbar badge", () => {
  test("✓ when ready, ! on a failed extraction, cleared on a new page", async () => {
    const env = loadBackground();
    const flush = () => new Promise(resolve => setImmediate(resolve));
    stubSegments(env, n => (n < 2 ? 200 : 404));
    await runDrDownload(env);
    await flush();
    assert.deepEqual(plain(env.badges[1]), { text: "✓", color: "#137333" });

    await env.bg.setStatus(1, { state: "error", candidateUrl: "https://x", error: "HTTP 500" });
    await flush();
    assert.deepEqual(plain(env.badges[1]), { text: "!", color: "#b3261e" });

    await new Promise(resolve => env.listeners["runtime.onMessage"](
      { type: "PAGE_LOADED" }, { tab: { id: 1, url: DR_PAGE }, frameId: 0 }, resolve));
    await flush();
    assert.equal(env.badges[1].text, "");
  });

  test("no badge for the 'not a supported page' message", async () => {
    const env = loadBackground();
    env.activeTab = { id: 1, url: "https://example.com/" };
    await env.bg.startLooking();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.badges[1].text, "");
  });
});

describe("retrying a failed extraction", () => {
  test("re-runs a failed DR download from the captured segment URL", async () => {
    const env = loadBackground();
    let failing = true;
    stubSegments(env, n => (failing && n === 1 ? 500 : n < 2 ? 200 : 404));
    await env.bg.startDownloadFromSubtitleUrl(1, DR_PAGE, `${SEGMENT_PREFIX}5.vtt`, "webRequest");
    assert.equal((await env.bg.getStatus(1)).state, "error");

    failing = false;
    const immediate = await env.bg.retryExtraction();
    assert.equal(immediate.state, "looking");
    for (let i = 0; i < 20 && (await env.bg.getStatus(1)).state !== "ready"; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal((await env.bg.getStatus(1)).state, "ready");
    assert.ok(env.store["files:1"].srt.includes("Farvel"));
  });

  test("re-runs a failed TV2 extraction from the captured manifest", async () => {
    const env = loadBackground();
    const TV2_PAGE = "https://play.tv2.dk/afspil/test";
    const MPD = "https://cdn.akamaized.net/v/single.mpd";
    env.activeTab = { id: 1, url: TV2_PAGE };
    env.offscreenReply = async () => ({ ok: false, error: "HTTP 503" });
    await env.bg.startTv2Extraction(1, TV2_PAGE, MPD);
    assert.equal((await env.bg.getStatus(1)).state, "error");

    env.offscreenReply = async () => ({ ok: true, vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n", cueCount: 1 });
    await env.bg.retryExtraction();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await env.bg.getStatus(1)).state, "ready");
  });

  test("does nothing for errors without a captured URL", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "error", pageUrl: DR_PAGE, error: "x" };
    const status = await env.bg.retryExtraction();
    assert.equal(status.state, "error");
  });
});

describe("dialogue only", () => {
  const VTT = [
    "WEBVTT",
    "00:00:01.000 --> 00:00:02.000\n[dramatisk musik]",
    "00:00:03.000 --> 00:00:04.000\nPETER: Hej med dig.\n(DØR SMÆKKER)",
    "00:00:05.000 --> 00:00:06.000\n- Kommer du?\n- <i>(griner)</i> Ja!",
    "00:00:07.000 --> 00:00:08.000\n♪ ♪",
    "00:00:09.000 --> 00:00:10.000\n♪ Jeg synger ♪\nKlokken er 10:30",
    "00:00:11.000 --> 00:00:12.000\nKL. 12:00 i morgen\nTV2: nyheder\n<i>ANNE-MARIE: Hej"
  ].join("\n\n") + "\n";

  test("strips sound descriptions, speaker labels and empty cues", () => {
    const { bg } = loadBackground();
    const srt = bg.convertVttToSrt(bg.removeSoundDescriptions(VTT));
    assert.equal(srt, [
      "1\n00:00:03,000 --> 00:00:04,000\nHej med dig.",
      "2\n00:00:05,000 --> 00:00:06,000\n- Kommer du?\n- Ja!",
      "3\n00:00:09,000 --> 00:00:10,000\n♪ Jeg synger ♪\nKlokken er 10:30",
      "4\n00:00:11,000 --> 00:00:12,000\nKL. 12:00 i morgen\nTV2: nyheder\n<i>Hej"
    ].join("\n\n") + "\n");
  });

  test("applies to downloads only when the setting is on", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "ready", pageUrl: DR_PAGE, hasFiles: true, srtFilename: "x.srt" };
    env.store["files:1"] = { vtt: VTT, srt: env.bg.convertVttToSrt(VTT) };
    const downloaded = () => decodeURIComponent(env.downloads.at(-1).url.split(",").slice(1).join(","));

    await env.bg.triggerDownload("srt");
    assert.match(downloaded(), /PETER: Hej/);

    env.local.dialogueOnly = true;
    await env.bg.triggerDownload("srt");
    assert.doesNotMatch(downloaded(), /PETER|DØR|musik/);
    assert.match(downloaded(), /Hej med dig\./);
  });
});

describe("end of DR segments", () => {
  test("a 404 ends the walk", async () => {
    const env = loadBackground();
    stubSegments(env, n => (n < 2 ? 200 : 404));
    assert.equal((await runDrDownload(env)).state, "ready");
  });

  test("a 403 ends the walk when the previous segment still loads", async () => {
    const env = loadBackground();
    const calls = stubSegments(env, n => (n < 2 ? 200 : 403));
    const status = await runDrDownload(env);
    assert.equal(status.state, "ready");
    assert.equal(calls[1], 2, "segment 1 is fetched again to confirm");
  });

  test("a 403 after access was lost fails instead of cutting the file short", async () => {
    const env = loadBackground();
    // Segment 1 loads once, then the token expires: everything gives 403.
    stubSegments(env, (n, attempt) => (n === 0 || (n === 1 && attempt === 1) ? 200 : 403));
    const status = await runDrDownload(env);
    assert.equal(status.state, "error");
    assert.match(status.error, /stopped loading partway \(HTTP 403, the previous segment now gives HTTP 403\)/);
    assert.equal(env.store["files:1"], undefined);
  });
});

describe("extractions superseded by a new page", () => {
  const TV2_A = "https://play.tv2.dk/afspil/episode-a";
  const TV2_B = "https://play.tv2.dk/afspil/episode-b";
  const MPD_A = "https://cdn.akamaized.net/a/single.mpd";
  const MPD_B = "https://cdn.akamaized.net/b/single.mpd";
  const vttFor = text => `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${text}\n`;

  // Episode A's extraction waits until finishA() is called; B's finishes at once.
  function setUp() {
    const env = loadBackground();
    let finishA;
    const aResult = new Promise(resolve => { finishA = () => resolve({ ok: true, vtt: vttFor("A"), cueCount: 1 }); });
    env.offscreenReply = async message => (message.mpdUrl === MPD_A ? aResult : { ok: true, vtt: vttFor("B"), cueCount: 1 });
    return { env, finishA: () => finishA() };
  }

  const tick = () => new Promise(resolve => setTimeout(resolve, 5));

  test("a reload to another episode starts its own extraction; A's late result is dropped", async () => {
    const { env, finishA } = setUp();
    const runA = env.bg.startTv2Extraction(1, TV2_A, MPD_A);
    await tick();

    await new Promise(resolve => env.listeners["runtime.onMessage"](
      { type: "PAGE_LOADED" }, { tab: { id: 1, url: TV2_B }, frameId: 0 }, resolve));
    const statusB = await env.bg.startTv2Extraction(1, TV2_B, MPD_B);
    assert.equal(statusB.state, "ready");
    assert.equal(statusB.pageUrl, TV2_B);

    finishA();
    await runA;
    const status = await env.bg.getStatus(1);
    assert.equal(status.pageUrl, TV2_B);
    assert.match(env.store["files:1"].vtt, /\nB\n/);
  });

  test("an in-page navigation to another episode does the same", async () => {
    const { env, finishA } = setUp();
    const runA = env.bg.startTv2Extraction(1, TV2_A, MPD_A);
    await tick();

    const statusB = await env.bg.startTv2Extraction(1, TV2_B, MPD_B);
    assert.equal(statusB.state, "ready");
    finishA();
    await runA;
    assert.equal((await env.bg.getStatus(1)).pageUrl, TV2_B);
    assert.match(env.store["files:1"].vtt, /\nB\n/);
  });

  test("nothing is stored for a tab closed mid-extraction", async () => {
    const { env, finishA } = setUp();
    const runA = env.bg.startTv2Extraction(1, TV2_A, MPD_A);
    await tick();
    env.listeners["tabs.onRemoved"](1);
    await tick();
    finishA();
    await runA;
    assert.equal(env.store["status:1"], undefined);
    assert.equal(env.store["files:1"], undefined);
  });

  test("progress from a superseded TV2 extraction is ignored", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "running", pageUrl: TV2_B, mpdUrl: MPD_B, segmentCount: 2 };
    await new Promise(resolve => env.listeners["runtime.onMessage"](
      { type: "TV2_PROGRESS", tabId: 1, mpdUrl: MPD_A, done: 9, total: 10 }, {}, resolve));
    assert.equal(env.store["status:1"].segmentCount, 2);
  });
});

describe("extraction interrupted by a service-worker restart", () => {
  test("opening the popup restarts it from the manifest it had found", async () => {
    const env = loadBackground();
    const TV2_PAGE = "https://play.tv2.dk/afspil/test";
    const MPD = "https://cdn.akamaized.net/v/single.mpd";
    env.activeTab = { id: 1, url: TV2_PAGE };
    // Left behind by the previous service worker: running, but no run in memory.
    env.store["status:1"] = { state: "running", pageUrl: TV2_PAGE, candidateUrl: MPD, candidateSource: "tv2-mpd", mpdUrl: MPD };
    env.offscreenReply = async () => ({ ok: true, vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n", cueCount: 1 });

    const status = await env.bg.startLooking();
    assert.equal(status.state, "looking");
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await env.bg.getStatus(1)).state, "ready");
  });

  test("without a found URL it just looks again", async () => {
    const env = loadBackground();
    env.store["status:1"] = { state: "found", pageUrl: DR_PAGE };
    const status = await env.bg.startLooking();
    assert.equal(status.state, "looking");
  });
});
