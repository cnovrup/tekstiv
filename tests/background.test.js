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
