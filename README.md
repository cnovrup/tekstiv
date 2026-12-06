# DR TV & TV2 Play Subtitle Downloader

A Manifest V3 Edge/Chrome extension that extracts subtitles from two Danish streaming services and offers `.vtt` and `.srt` downloads.

## Compatability
Is currently only compatible with Chrome and Edge. 
TV2 player does not support Firefox, so this plugin is not tested there.
Testing in Safari is still pending. 

## Install locally

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this `dr-vtt-downloader` folder.
5. Open a DR TV episode (`dr.dk/drtv/…`) or a TV2 Play episode (`play.tv2.dk/afspil/…`).
6. Click the extension icon.
7. Start or seek playback and wait for the subtitle/manifest request to appear.

The popup updates when subtitles are found. Once the combined subtitles are ready, it shows the output names plus **Download VTT** and **Download SRT** buttons.

## Injecting a custom subtitle file
The native feature to inject subtitles is still being tested and might not be fully functional. For more reliable subtitle injection, refer to the external plugin (Substital)[https://chromewebstore.google.com/detail/substital-add-subtitles-t/kkkbiiikppgjdiebcabomlbidfodipjg]

### Native subtitle injection
The popup also accepts an uploaded `.vtt`/`.srt` file ("Use subtitle file").

- On **DR TV**, the uploaded file is added as a native `<track>` on the page's `<video>` element (see `subtitle-bridge.js`'s `INJECT_TRACK` handler) and set to `showing`.
- On **TV2 Play**, uploading instead replaces the subtitles at the network layer (`tv2-subtitle-injector.js`, a MAIN-world content script), so the player's *own* TTML renderer displays the uploaded text instead of the original captions rather than layering a second track on top:
  1. It watches for the `single.mpd` manifest response and parses it (via the shared helpers in `dash-ttml-utils.js`) to know the exact URLs of every STPP/TTML subtitle segment the player will fetch.
  2. When the player fetches one of those segment URLs (via `fetch` or `XMLHttpRequest`), the real response is still fetched first — its fragmented-MP4 `mdat` box is located, and the embedded TTML's own `begin`/`end` timestamps establish the time window that segment covers.
  3. Uploaded cues overlapping that window are rebuilt into a new TTML document (same root/namespace as the original, only the `<p>` cues differ), re-encoded into the `mdat` box, and the `moof > traf > trun` sample-size field is patched to match the new byte length.
  4. The rebuilt segment is returned to the player in place of the original, so the swap is invisible to it.

  This only works when a fragment holds exactly one sample and explicitly encodes a per-sample size in its `trun` box (the common case for DASH text tracks with variable-length cues); anything else (multi-sample fragments, `sidx`-indexed segments, fixed-size samples) is detected and left untouched so playback never breaks — it just means the original captions stay on screen for that fragment. Because this manipulates the exact binary segment format TV2 happens to serve, it is inherently fragile to upstream changes and is best verified live in the browser console (`[TV2 injector]` logs) after any TV2 Play player update.

## The way it works:
### DR TV (`dr.dk/drtv/`, `dr.dk/tv/`)

1. Watches network requests from DR TV pages whose URL path starts with `/drtv/` or `/tv/`.
2. Detects Akamai subtitle segment URLs matching `segment_<number>.vtt`.
3. Replaces `/subtitles/Foreign-` with `/subtitles/Foreign_HardOfHearing-` before generating subtitle downloads.
4. Extracts the base subtitle URL from the adjusted candidate.
5. Always fetches from `segment_0.vtt`, then `segment_1.vtt`, `segment_2.vtt`, and so on until the first non-200 response.
6. Combines successful segments into one `.vtt` file, then converts it to `.srt`.

### TV2 Play (`play.tv2.dk/afspil/`)

1. Watches network requests from TV2 Play pages whose URL path starts with `/afspil/`.
2. Detects the MPEG-DASH manifest request (`single.mpd`).
3. Hands the manifest URL to an offscreen document (`tv2-offscreen.js`, a JS port of `extract_dash_subtitles.py`) which the service worker uses because MV3 workers have no `DOMParser`.
4. The offscreen document parses the DASH manifest, downloads the STPP/TTML subtitle segments, extracts the embedded TTML, and builds a combined `.vtt`.
5. The service worker converts that VTT into `.srt`.

Both paths then show that subtitles were found, the output file names, and VTT/SRT download buttons in the popup, and open a browser download prompt for the selected file.

## Change the matched subtitle URL

Edit `SUBTITLE_URL_PREFIX` in `background.js` and the matching `host_permissions` entry in `manifest.json` if DR changes the subtitle CDN. For TV2, the manifest is matched by `TV2_MPD_RE` (`single.mpd`); the CDN is covered by the `*://*.akamaized.net/*` host permission.

## Debug logs

Debug logging is enabled with `DEBUG = true` in `background.js`, `subtitle-hunter.js`, `subtitle-bridge.js`, `tv2-offscreen.js`, `tv2-subtitle-injector.js`, and `popup.js`.

- Page console: look for `[DR VTT hunter]`, `[DR VTT bridge]`, and (TV2 Play only) `[TV2 injector]` for the subtitle-replacement pipeline.
- Popup console: right-click the extension popup and inspect it, then look for `[DR VTT popup]`.
- Background console: open `edge://extensions`, find the extension, click the service worker inspect link, then look for `[DR VTT background]`.
- Offscreen (TV2) console: from the same service-worker inspect view or the extension's details, inspect the offscreen document and look for `[TV2 offscreen]`.

## Contributions
Contributions and bug reports are very welcome. Feel free to report an issue, suggest improvements, or create a pull request to fix/improve anything. 
