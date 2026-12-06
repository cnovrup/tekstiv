(function subtitleHunter() {
  if (window.__subHunter) return;
  window.__subHunter = true;

  const DEBUG = globalThis.TEKSTIV_DEBUG === true; // set in debug-config.js

  const debug = (...args) => {
    if (DEBUG) console.log("[DR VTT hunter]", ...args);
  };

  const warn = (...args) => {
    if (DEBUG) console.warn("[DR VTT hunter]", ...args);
  };

  const isSubtitle = (url) => {
    const u = String(url).toLowerCase();
    if (location.hostname === "play.tv2.dk") return /single\.mpd(?:[?#]|$)/.test(u);
    // .vtt / caption tracks (DR TV) or the DASH manifest (TV2 Play).
    return /\.vtt(?:[?#]|$)|webvtt|subtitle|caption|single\.mpd(?:[?#]|$)/.test(u);
      //|| (u.includes('.m3u8') && /sub|text|cc/.test(u));
  };

  // Keep a rolling buffer of recent hits, readable from the popup.
  const HITS_KEY = '__subHunterHits';
  const MAX_HITS = 200;
  window[HITS_KEY] = window[HITS_KEY] || [];

  const recordHit = (source, url, extra = {}) => {
    const hit = {
      source,
      url,
      method: extra.method || 'GET',
      status: extra.status,
      stack: extra.stack,
      initiator: extra.initiator,
      timestamp: Date.now(),
      frame: location.href,
    };

    const hits = window[HITS_KEY];
    hits.push(hit);
    if (hits.length > MAX_HITS) hits.shift();
    debug("subtitle candidate recorded", {
      source,
      method: hit.method,
      url: String(url),
      hitCount: hits.length,
      frame: hit.frame
    });

    // Pretty console log
    if (DEBUG) {
      console.groupCollapsed(
        `%c[SUB:${source}]%c ${hit.method} ${url}`,
        'color:#fff;background:#cf222e;padding:2px 6px;border-radius:3px;font-weight:bold',
        ''
      );
      if (hit.status !== undefined) console.log('Status:', hit.status);
      if (hit.initiator) console.log('Initiator:', hit.initiator);
      if (hit.stack) console.log('Stack:', hit.stack);
      else console.trace();
      console.groupEnd();
    }

    // Notify the isolated content script (via window.postMessage) so it can
    // forward to the popup. We can't call chrome.* APIs from MAIN world.
    window.postMessage({ __subHunter: true, hit }, '*');
  };

  // 1. Main-thread fetch
  const origFetch = window.fetch;
  if (origFetch) {
    debug("fetch hook installed");
    window.fetch = function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
      if (url && isSubtitle(url)) {
        recordHit('fetch', url, { method: args[1]?.method || 'GET' });
      }
      return origFetch.apply(this, args);
    };
  }

  // 2. Main-thread XHR
  const OrigXHR = window.XMLHttpRequest;
  if (OrigXHR) {
    debug("XHR hook installed");
    function PatchedXHR() {
      const xhr = new OrigXHR();
      const open = xhr.open;
      xhr.open = function (method, url, ...rest) {
        if (url && isSubtitle(url)) recordHit('xhr', url, { method });
        return open.call(this, method, url, ...rest);
      };
      return xhr;
    }
    PatchedXHR.prototype = OrigXHR.prototype;
    // Inherit static members (XMLHttpRequest.DONE etc.) so page code comparing
    // readyState against them keeps working.
    Object.setPrototypeOf(PatchedXHR, OrigXHR);
    window.XMLHttpRequest = PatchedXHR;
  }

  // Requests made from Web Workers are not hooked here: wrapping workers broke
  // module workers and relative imports, and the background's webRequest
  // listeners already see worker-initiated requests.

  // 3. PerformanceObserver - native browser fetches
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest') continue;
          if (isSubtitle(entry.name)) {
            recordHit('native', entry.name, {
              status: entry.responseStatus,
              initiator: entry.initiatorType,
            });
          }
        }
      });
      observer.observe({ type: 'resource', buffered: true });
      debug("PerformanceObserver hook installed");
    } catch (e) {
      warn('PerformanceObserver unavailable:', e);
    }
  }

  // Allow the popup to ask for current hits via a window message.
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (e.data?.__subHunterRequest === 'getHits') {
      debug("hit buffer requested", { hitCount: window[HITS_KEY].length });
      window.postMessage({ __subHunter: true, hits: window[HITS_KEY] }, '*');
    }
    if (e.data?.__subHunterRequest === 'clear') {
      debug("hit buffer cleared");
      window[HITS_KEY] = [];
    }
  });

  debug("armed on page - watching for subtitle requests", location.href);
})();
