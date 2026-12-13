// Test helpers: load the extension's plain scripts into sandboxes with just
// enough of the chrome.* / browser APIs stubbed for them to run.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");

// Loads background.js into a vm context with an in-memory storage.session,
// captured event listeners and recorded downloads. `fetch` and
// `offscreenReply` can be swapped per test via the returned object.
function loadBackground() {
  const store = {};
  const listeners = {};
  const downloads = [];
  const badges = {};
  const local = {};
  const listener = name => ({ addListener: fn => { listeners[name] = fn; } });

  const env = {
    store,
    listeners,
    downloads,
    badges,
    local,
    // What the page reports for GET_PAGE_TITLE; null = no content script.
    pageTitle: null,
    activeTab: { id: 1, url: "https://www.dr.dk/drtv/episode/test_123" },
    fetch: async () => { throw new Error("fetch not stubbed"); },
    offscreenReply: async () => ({ ok: false, error: "offscreen not stubbed" })
  };

  const ctx = {
    console: { log() {}, warn() {} },
    URL,
    setTimeout: fn => setTimeout(fn, 0), // skip retry back-off delays
    importScripts() {},
    fetch: (...args) => env.fetch(...args),
    chrome: {
      storage: {
        session: {
          async set(items) { Object.assign(store, structuredClone(items)); },
          async get(key) { return key in store ? { [key]: structuredClone(store[key]) } : {}; },
          async remove(keys) { for (const key of [].concat(keys)) delete store[key]; }
        },
        local: {
          async set(items) { Object.assign(local, structuredClone(items)); },
          async get(key) { return key in local ? { [key]: local[key] } : {}; }
        }
      },
      action: {
        async setBadgeText({ tabId, text }) { badges[tabId] = { ...badges[tabId], text }; },
        async setBadgeBackgroundColor({ tabId, color }) { badges[tabId] = { ...badges[tabId], color }; }
      },
      tabs: {
        onRemoved: listener("tabs.onRemoved"),
        async query() { return [env.activeTab]; },
        async get() { return env.activeTab; },
        async sendMessage(_tabId, message) {
          if (message.type !== "GET_PAGE_TITLE") return undefined;
          if (!env.pageTitle) throw new Error("Could not establish connection.");
          return env.pageTitle;
        }
      },
      webRequest: { onBeforeRequest: { addListener() {} } },
      runtime: {
        onMessage: listener("runtime.onMessage"),
        sendMessage: message => env.offscreenReply(message)
      },
      offscreen: { async hasDocument() { return true; } },
      downloads: { async download(options) { downloads.push(options); } }
    }
  };

  vm.createContext(ctx);
  vm.runInContext(read("background.js"), ctx, { filename: "background.js" });
  // Function declarations become properties of the context's global object.
  env.bg = ctx;
  return env;
}

// Loads classic scripts into one jsdom window (concatenated, so top-level
// const/let declarations are shared the way they are between <script> tags).
function loadInDom(files, { url = "https://play.tv2.dk/afspil/test", setup = () => {} } = {}) {
  const dom = new JSDOM("", { url, runScripts: "outside-only" });
  const win = dom.window;
  Object.assign(win, { TextEncoder, TextDecoder, Response, Headers });
  win.console = { log() {}, warn() {} };
  setup(win);
  win.eval(files.map(read).join("\n;\n"));
  return win;
}

// --- Minimal ISO-BMFF (fragmented MP4) builders for TTML subtitle segments.

function box(type, ...payloads) {
  const body = Buffer.concat(payloads);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

function u32(...values) {
  const buffer = Buffer.alloc(4 * values.length);
  values.forEach((value, index) => buffer.writeUInt32BE(value >>> 0, index * 4));
  return buffer;
}

// moof > (mfhd, traf > (tfhd, trun[data_offset | sample_size, 1 sample])), mdat.
function ttmlSegment(ttml) {
  const payload = Buffer.from(ttml, "utf8");
  const trun = box("trun", u32(0x000201, 1, 0, payload.length));
  const moof = box("moof", box("mfhd", u32(0, 1)), box("traf", box("tfhd", u32(0x020000, 1)), trun));
  return Buffer.concat([moof, box("mdat", payload)]);
}

// Returns { ttml, mdatPayloadSize, trunSampleSize } for a segment built above.
function readTtmlSegment(arrayBuffer) {
  const buffer = Buffer.from(arrayBuffer);
  const result = {};
  for (let offset = 0; offset < buffer.length;) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    if (type === "mdat") {
      result.ttml = buffer.toString("utf8", offset + 8, offset + size);
      result.mdatPayloadSize = size - 8;
    }
    if (type === "moof") {
      const trunAt = buffer.indexOf("trun", offset);
      result.trunSampleSize = buffer.readUInt32BE(trunAt + 4 + 12);
    }
    offset += size;
  }
  return result;
}

function textMpd({ timescale = 1000, presentationTimeOffset = 0, segmentDuration = 10000, count = 3 } = {}) {
  return `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period>
  <AdaptationSet contentType="text" lang="da">
    <Representation id="sub" codecs="stpp">
      <SegmentTemplate timescale="${timescale}" presentationTimeOffset="${presentationTimeOffset}"
        initialization="init.mp4" media="sub_$Time$.mp4">
        <SegmentTimeline><S t="0" d="${segmentDuration}" r="${count - 1}"/></SegmentTimeline>
      </SegmentTemplate>
    </Representation>
  </AdaptationSet>
</Period></MPD>`;
}

const TTML_NS = 'xmlns="http://www.w3.org/ns/ttml"';

module.exports = { loadBackground, loadInDom, ttmlSegment, readTtmlSegment, textMpd, TTML_NS };
