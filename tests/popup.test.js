const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");

// Loads popup.html (without its <script> tags) and runs popup.js against it,
// with every background reply set to `initialStatus`.
function loadPopup(initialStatus = { state: "looking" }) {
  const html = read("popup.html").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  const win = dom.window;
  win.console = { log() {}, warn() {} };
  win.setInterval = () => 0; // no status polling in tests
  win.chrome = { runtime: { sendMessage: (_message, reply) => reply(initialStatus) } };
  win.eval(read("popup.js"));
  return win;
}

const actionsHidden = win => win.document.getElementById("actions").hidden;

describe("popup download buttons", () => {
  test("hidden while looking, found or running", () => {
    const win = loadPopup();
    assert.equal(actionsHidden(win), true);
    for (const state of ["idle", "looking", "found", "running"]) {
      win.render({ state, hasFiles: false });
      assert.equal(actionsHidden(win), true, state);
    }
  });

  test("hidden on error, even if an earlier file existed", () => {
    const win = loadPopup();
    win.render({ state: "error", error: "x", hasFiles: true });
    assert.equal(actionsHidden(win), true);
  });

  test("hidden when ready is reported without finished files", () => {
    const win = loadPopup();
    win.render({ state: "ready", hasFiles: false });
    assert.equal(actionsHidden(win), true);
  });

  test("shown once the files are ready, and hidden again when the tab starts over", () => {
    const win = loadPopup();
    win.render({ state: "ready", hasFiles: true });
    assert.equal(actionsHidden(win), false);
    win.render({ state: "downloaded", hasFiles: true, lastDownloadedFormat: "srt" });
    assert.equal(actionsHidden(win), false);
    assert.equal(win.document.getElementById("download-srt").textContent, "SRT again");
    win.render({ state: "looking" });
    assert.equal(actionsHidden(win), true);
  });

  test("filenames are only listed once the files are ready", () => {
    const win = loadPopup();
    const names = { filename: "ep.vtt", srtFilename: "ep.srt" };
    const statusText = () => win.document.getElementById("status").textContent;

    for (const state of ["looking", "found", "running", "error"]) {
      win.render({ state, ...names, hasFiles: false });
      assert.doesNotMatch(statusText(), /ep\.(vtt|srt)/, state);
    }
    win.render({ state: "ready", ...names, hasFiles: false });
    assert.doesNotMatch(statusText(), /ep\.(vtt|srt)/);

    win.render({ state: "ready", ...names, hasFiles: true });
    assert.match(statusText(), /ep\.srt/);
  });

  test("only the SRT download is offered for now", () => {
    const win = loadPopup();
    win.render({ state: "ready", filename: "ep.vtt", srtFilename: "ep.srt", hasFiles: true });
    const doc = win.document;
    assert.equal(doc.getElementById("download-vtt").hidden, true);
    assert.equal(doc.getElementById("download-srt").hidden, false);
    assert.doesNotMatch(doc.getElementById("status").textContent, /ep\.vtt/);
  });

  test("the hidden attribute actually hides the button row", () => {
    // .actions sets display:flex, which would otherwise override [hidden].
    assert.match(read("popup.html"), /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  });
});
