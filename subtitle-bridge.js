(() => {
  if (window.__subHunterBridge) return;
  window.__subHunterBridge = true;

  const DEBUG = globalThis.TEKSTIV_DEBUG === true; // set in debug-config.js

  const debug = (...args) => {
    if (DEBUG) console.log("[DR VTT bridge]", ...args);
  };

  const warn = (...args) => {
    if (DEBUG) console.warn("[DR VTT bridge]", ...args);
  };

  debug("bridge loaded", location.href);

  // A new top-level document means the page was loaded or reloaded: let the
  // background forget this tab's previous subtitle result.
  if (window === window.top) {
    chrome.runtime.sendMessage({ type: "PAGE_LOADED" }, () => {
      if (chrome.runtime.lastError) warn("PAGE_LOADED not delivered", chrome.runtime.lastError.message);
    });
  }

  // TV2 Play's player shows the episode as a heading ("The Julekalender:
  // 9. december") above a label row whose first item is
  // <span title="Sæson 1, Episode 9">S1:E9</span>. The class names are
  // generated, so labels are found by their title attribute and the heading
  // is the element right before the label row. Episode lists elsewhere on the
  // page may use the same labels, so the one sharing the deepest ancestor
  // with the video (i.e. sitting in the player) wins.
  function depth(node) {
    let count = 0;
    for (let current = node; current; current = current.parentNode) count += 1;
    return count;
  }

  function commonAncestorDepth(a, b) {
    for (let current = a; current; current = current.parentNode) {
      if (current.contains(b)) return depth(current);
    }
    return 0;
  }

  function readTv2PlayerHeading() {
    const video = [...document.querySelectorAll("video")]
      .sort((a, b) => (b.duration || 0) - (a.duration || 0))[0] ?? null;
    let best = null;
    let bestDepth = -1;
    for (const episodeLabel of document.querySelectorAll('span[title^="Sæson"]')) {
      const heading = episodeLabel.parentElement?.previousElementSibling;
      if (!heading?.textContent.trim()) continue;
      const closeness = video ? commonAncestorDepth(episodeLabel, video) : 0;
      if (closeness > bestDepth) {
        best = { heading: heading.textContent.trim(), episodeLabel: episodeLabel.getAttribute("title") };
        bestDepth = closeness;
      }
    }
    return best;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TV2_INJECT_SUBTITLES") {
      debug("forwarding custom cues to TV2 subtitle injector", {
        label: message.label,
        count: message.cues?.length
      });
      window.postMessage({ __tv2InjectorCues: true, cues: message.cues, label: message.label }, "*");
      sendResponse({ ok: true });
      return true;
    }

    // Background asks for the page title to name the subtitle files after the
    // episode. It sends this to the top frame only.
    if (message?.type === "GET_PAGE_TITLE") {
      sendResponse({
        title: document.title,
        ogTitle: document.querySelector('meta[property="og:title"]')?.content || "",
        player: readTv2PlayerHeading()
      });
      return true;
    }

    if (message?.type !== "INJECT_TRACK") return false;

    debug("injecting subtitle track from uploaded file", { label: message.label });

    try {
      const allVideos = [...document.querySelectorAll("video")];
      const video = allVideos.sort((a, b) => (b.duration || 0) - (a.duration || 0))[0] ?? null;

      if (!video) {
        warn("no video element found on page");
        sendResponse({ ok: false, error: "No video element found on page." });
        return true;
      }

      [...video.querySelectorAll("track")].forEach(t => {
        if (t.kind === "subtitles" || t.kind === "captions") t.remove();
      });

      const blob = new Blob([message.vttContent], { type: "text/vtt" });
      const blobUrl = URL.createObjectURL(blob);
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.label = message.label || "Uploaded";
      track.srclang = "da";
      track.src = blobUrl;
      track.default = true;
      video.appendChild(track);

      setTimeout(() => {
        if (track.track) {
          track.track.mode = "showing";
          debug("track mode set to showing");
        }
      }, 200);

      sendResponse({ ok: true });
    } catch (error) {
      warn("INJECT_TRACK failed", error);
      sendResponse({ ok: false, error: error.message });
    }
    return true;
  });

  window.addEventListener("message", event => {
    if (event.source !== window) return;

    const message = event.data;
    if (!message?.__subHunter || !message.hit?.url) return;

    debug("forwarding subtitle hit to background", {
      source: message.hit.source,
      method: message.hit.method,
      url: message.hit.url,
      frame: message.hit.frame
    });

    chrome.runtime.sendMessage(
      {
        type: "SUBTITLE_HIT",
        hit: message.hit
      },
      response => {
        if (chrome.runtime.lastError) {
          warn("background did not accept subtitle hit", chrome.runtime.lastError.message);
          return;
        }

        debug("background accepted subtitle hit", response);
      }
    );
  });
})();
