// Single switch for console logging in every extension context: background
// service worker (importScripts), popup, offscreen document, and the content
// scripts (listed first in each manifest.json content_scripts entry).
//
// `var`, not `const`: on TV2 Play this file is injected twice into the same
// MAIN world (once per content_scripts entry), and a repeated `const`
// declaration would throw.
var TEKSTIV_DEBUG = true;
