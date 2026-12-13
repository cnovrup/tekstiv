const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadInDom, ttmlSegment, readTtmlSegment, textMpd, TTML_NS } = require("./helpers");

const MPD_URL = "https://cdn.akamaized.net/v/single.mpd";
const segmentUrl = time => `https://cdn.akamaized.net/v/sub_${time}.mp4`;

// Three 10 s segments: one with an original cue at 4-6 s, one with an empty
// <body/> (a silent stretch), and one with no <body> at all (prefixed TTML).
const ORIGINAL_SEGMENTS = {
  0: ttmlSegment(`<?xml version="1.0" encoding="UTF-8"?><tt ${TTML_NS}><head/><body><div><p begin="00:00:04.000" end="00:00:06.000">Original</p></div></body></tt>`),
  10000: ttmlSegment(`<?xml version="1.0" encoding="UTF-8"?><tt ${TTML_NS}><head/><body/></tt>`),
  20000: ttmlSegment(`<tt:tt xmlns:tt="http://www.w3.org/ns/ttml"><tt:head/></tt:tt>`)
};

const UPLOADED_CUES = [
  { start: 1, end: 3, text: "A before original cue" },
  { start: 9, end: 11, text: "C spans boundary" },
  { start: 12, end: 14, text: "B in silent segment\nline 2" },
  { start: 22, end: 23, text: "D in body-less segment" }
];

async function setUpInjector(mpdOptions) {
  const win = loadInDom(["debug-config.js", "dash-ttml-utils.js", "tv2-subtitle-injector.js"], {
    setup: w => {
      w.fetch = async url => {
        if (url === MPD_URL) return new Response(textMpd(mpdOptions));
        return new Response(ORIGINAL_SEGMENTS[Number(url.match(/sub_(\d+)/)[1])]);
      };
    }
  });

  // Player loads the manifest (indexed asynchronously), then the user uploads.
  await win.fetch(MPD_URL);
  await new Promise(resolve => setTimeout(resolve, 10));
  win.dispatchEvent(new win.MessageEvent("message", {
    source: win,
    data: { __tv2InjectorCues: true, label: "test", cues: UPLOADED_CUES }
  }));
  return win;
}

async function fetchSegment(win, time) {
  const buffer = await (await win.fetch(segmentUrl(time))).arrayBuffer();
  const segment = readTtmlSegment(buffer);
  const cues = [...segment.ttml.matchAll(/<(?:tt:)?p begin="([^"]+)" end="([^"]+)">(.*?)<\/(?:tt:)?p>/g)]
    .map(([, begin, end, body]) => `${begin}-${end} ${body.replace(/<(?:tt:)?br\/>/g, " / ")}`);
  return { ...segment, cues, replaced: !Buffer.from(buffer).equals(ORIGINAL_SEGMENTS[time]) };
}

describe("TV2 subtitle injector", () => {
  test("uses manifest segment windows, filling silent and body-less segments", async () => {
    const win = await setUpInjector({});

    const first = await fetchSegment(win, 0);
    assert.deepEqual(first.cues, [
      "00:00:01.000-00:00:03.000 A before original cue",
      "00:00:09.000-00:00:10.000 C spans boundary"
    ]);

    const silent = await fetchSegment(win, 10000);
    assert.deepEqual(silent.cues, [
      "00:00:10.000-00:00:11.000 C spans boundary",
      "00:00:12.000-00:00:14.000 B in silent segment / line 2"
    ]);

    const bodyless = await fetchSegment(win, 20000);
    assert.deepEqual(bodyless.cues, ["00:00:22.000-00:00:23.000 D in body-less segment"]);
    assert.match(bodyless.ttml, /<tt:body><tt:div><tt:p /);

    for (const segment of [first, silent, bodyless]) {
      assert.equal(segment.replaced, true);
      assert.equal(segment.trunSampleSize, segment.mdatPayloadSize, "trun sample size must match new mdat payload");
    }
  });

  test("falls back to cue-derived windows when manifest times disagree with the TTML", async () => {
    // A 60 s presentationTimeOffset shifts manifest windows away from the cue times.
    const win = await setUpInjector({ presentationTimeOffset: 60000 });

    const first = await fetchSegment(win, 0);
    assert.equal(first.replaced, true);
    assert.deepEqual(first.cues, [], "no uploaded cue overlaps the original 4-6 s cue");

    assert.equal((await fetchSegment(win, 10000)).replaced, false);
    assert.equal((await fetchSegment(win, 20000)).replaced, false);
  });

  test("passes segments through untouched until a file is uploaded", async () => {
    const win = loadInDom(["debug-config.js", "dash-ttml-utils.js", "tv2-subtitle-injector.js"], {
      setup: w => {
        w.fetch = async url => (url === MPD_URL
          ? new Response(textMpd())
          : new Response(ORIGINAL_SEGMENTS[0]));
      }
    });
    await win.fetch(MPD_URL);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await fetchSegment(win, 0)).replaced, false);
  });

  test("keeps XMLHttpRequest static constants", () => {
    const win = loadInDom(["debug-config.js", "dash-ttml-utils.js", "tv2-subtitle-injector.js"]);
    assert.equal(win.XMLHttpRequest.DONE, 4);
    assert.equal(win.XMLHttpRequest.OPENED, 1);
  });
});
