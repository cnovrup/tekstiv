const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadInDom } = require("./helpers");

// The element TV2 Play's player shows above the video.
const TV2_HEADING = `<div class="flex flex-row items-end flex-wrap justify-end mb-4"><div class="text-white z-10 flex flex-col pointer-events-none px-[var(--spacingLeft)] transition-opacity"><div class="text-subheaderline-l max-w-[700px]">The Julekalender: 9. december</div><div class="text-label-s mt-[8px] flex items-center"><span title="Sæson 1, Episode 9">S1:E9</span><span class="mx-2">•</span><span title="Varighed 10 minutter">10 min</span><span class="mx-2">•</span><img class="h-[22px]" alt="Frarådes børn under 7 år" src="https://cdn-play.tv2i.dk/7_invert.svg"></div></div><div class="flex-1"></div></div>`;

function loadBridge(bodyHtml) {
  let onMessage;
  const win = loadInDom(["subtitle-bridge.js"], {
    setup: w => {
      w.chrome = {
        runtime: {
          onMessage: { addListener: fn => { onMessage = fn; } },
          sendMessage: () => {},
          lastError: undefined
        }
      };
    }
  });
  win.document.title = "TV 2 Play - Serier, nyheder og underholdning";
  win.document.body.innerHTML = bodyHtml;
  return message => new Promise(resolve => onMessage(message, {}, resolve));
}

test("reports TV2's episode heading and season/episode label", async () => {
  const ask = loadBridge(TV2_HEADING);
  const reply = await ask({ type: "GET_PAGE_TITLE" });
  assert.equal(reply.title, "TV 2 Play - Serier, nyheder og underholdning");
  assert.deepEqual({ ...reply.player }, { heading: "The Julekalender: 9. december", episodeLabel: "Sæson 1, Episode 9" });
});

test("reports no player heading when the overlay is absent", async () => {
  const ask = loadBridge("<video></video>");
  const reply = await ask({ type: "GET_PAGE_TITLE" });
  assert.equal(reply.player, null);
});

test("prefers the label in the player over one in an episode list", async () => {
  const rail = `<section><div><div>Andet afsnit: 1. december</div><div><span title="Sæson 1, Episode 1">S1:E1</span></div></div></section>`;
  const player = `<div id="player"><video></video>${TV2_HEADING}</div>`;
  const ask = loadBridge(rail + player);
  const reply = await ask({ type: "GET_PAGE_TITLE" });
  assert.equal(reply.player.episodeLabel, "Sæson 1, Episode 9");
  assert.equal(reply.player.heading, "The Julekalender: 9. december");
});
