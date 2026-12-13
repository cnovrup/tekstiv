const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadInDom, ttmlSegment, textMpd, TTML_NS } = require("./helpers");

const MPD_URL = "https://cdn.akamaized.net/v/single.mpd";
const SEGMENT_COUNT = 12;

const segmentFor = index => ttmlSegment(
  `<?xml version="1.0" encoding="UTF-8"?><tt ${TTML_NS}><body><div>` +
  `<p begin="${index * 10 + 1}s" end="${index * 10 + 2}s">Cue ${index}</p>` +
  `</div></body></tt>`
);

// plan(index, attempt) -> HTTP status or an Error; responses arrive in a
// shuffled order so the test catches any dependence on completion order.
function setUpOffscreen(plan = () => 200) {
  const progress = [];
  const calls = {};
  let inFlight = 0;
  let maxInFlight = 0;

  const win = loadInDom(["debug-config.js", "dash-ttml-utils.js", "tv2-offscreen.js"], {
    url: "chrome-extension://test/tv2-offscreen.html",
    setup: w => {
      // Cap timer delays so retry back-off (500/1500 ms) doesn't slow the tests.
      const realSetTimeout = w.setTimeout.bind(w);
      w.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms || 0, 5));
      w.chrome = {
        runtime: {
          onMessage: { addListener() {} },
          sendMessage: async message => { progress.push(message); }
        }
      };
      w.fetch = async url => {
        if (url === MPD_URL) return new Response(textMpd({ count: SEGMENT_COUNT }));
        const index = Number(url.match(/sub_(\d+)/)[1]) / 10000;
        calls[index] = (calls[index] || 0) + 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, (index * 7) % 5));
        inFlight -= 1;
        const outcome = plan(index, calls[index]);
        if (outcome instanceof Error) throw outcome;
        return new Response(outcome === 200 ? segmentFor(index) : "", { status: outcome });
      };
    }
  });

  return { win, progress, calls, maxInFlight: () => maxInFlight };
}

describe("TV2 offscreen extractor", () => {
  test("fetches segments concurrently and keeps cues in manifest order", async () => {
    const { win, progress, maxInFlight } = setUpOffscreen();
    const result = await win.extractTv2Subtitles(MPD_URL, "da", 7);

    assert.equal(result.cueCount, SEGMENT_COUNT);
    const texts = [...result.vtt.matchAll(/Cue (\d+)/g)].map(match => Number(match[1]));
    assert.deepEqual(texts, [...Array(SEGMENT_COUNT).keys()]);
    assert.match(result.vtt, /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000\nCue 0\n/);

    assert.ok(maxInFlight() > 1, "segments should be fetched in parallel");
    assert.ok(maxInFlight() <= 4, "concurrency should be capped");
    assert.equal(progress.length, SEGMENT_COUNT);
    assert.deepEqual(JSON.parse(JSON.stringify(progress.at(-1))), { target: "background", type: "TV2_PROGRESS", tabId: 7, mpdUrl: MPD_URL, done: SEGMENT_COUNT, total: SEGMENT_COUNT });
  });

  test("retries transient failures", async () => {
    const { win, calls } = setUpOffscreen((index, attempt) =>
      index === 3 && attempt === 1 ? 503 : index === 5 && attempt < 3 ? new TypeError("Failed to fetch") : 200);
    const result = await win.extractTv2Subtitles(MPD_URL, "da", null);
    assert.equal(result.cueCount, SEGMENT_COUNT);
    assert.equal(calls[3], 2);
    assert.equal(calls[5], 3);
  });

  test("skips segments the server reports as missing", async () => {
    const { win } = setUpOffscreen(index => (index === 4 ? 404 : 200));
    const result = await win.extractTv2Subtitles(MPD_URL, "da", null);
    assert.equal(result.cueCount, SEGMENT_COUNT - 1);
    assert.doesNotMatch(result.vtt, /Cue 4\n/);
  });

  test("fails at once when a segment is refused (e.g. an expired token)", async () => {
    const { win, calls } = setUpOffscreen(index => (index === 6 ? 403 : 200));
    await assert.rejects(win.extractTv2Subtitles(MPD_URL, "da", null), /segment 7\/12 was refused \(HTTP 403\)/);
    assert.equal(calls[6], 1);
  });

  test("fails rather than leaving a gap when a segment keeps failing", async () => {
    const { win, calls } = setUpOffscreen(index => (index === 2 ? 503 : 200));
    await assert.rejects(win.extractTv2Subtitles(MPD_URL, "da", null), /segment 3\/12 .* after 3 attempts \(HTTP 503\)/);
    assert.equal(calls[2], 3);
  });
});
