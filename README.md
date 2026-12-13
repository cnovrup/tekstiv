# Tekstiv

*Sounds like* Tekst-TV *— subtitles for DR TV and TV2 Play.*

A Manifest V3 Edge/Chrome extension that extracts subtitles from two Danish streaming services and offers `.srt` downloads.

## Compatibility
Is currently only compatible with Chrome and Edge.
TV2 player does not support Firefox, so this plugin is not tested there.
Testing in Safari is still pending.

## Install locally

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this repository's folder.
5. Open a DR TV episode (`dr.dk/drtv/…`) or a TV2 Play episode (`play.tv2.dk/afspil/…`).
6. Click the extension icon.
7. Start or seek playback and wait for the subtitle/manifest request to appear.

The popup updates when subtitles are found, and the toolbar icon shows a green `✓` badge once they are ready. If extraction fails, click **Try again** in the popup (or reload the page). Once the combined subtitles are ready, the popup shows the file name, a **Download SRT** button and the **Dialogue only** option.

## Injecting a custom subtitle file
The native feature to inject subtitles is still being tested and might not be fully functional. For more reliable subtitle injection, refer to the external plugin [Substital](https://chromewebstore.google.com/detail/substital-add-subtitles-t/kkkbiiikppgjdiebcabomlbidfodipjg)

### Native subtitle injection
The popup also accepts an uploaded `.vtt`/`.srt` file ("Use custom subtitles").

- On **DR TV**, the uploaded file is added as a native `<track>` on the page's `<video>` element (see `subtitle-bridge.js`'s `INJECT_TRACK` handler) and set to `showing`.
- On **TV2 Play**, uploading instead replaces the subtitles at the network layer (`tv2-subtitle-injector.js`, a MAIN-world content script), so the player's *own* TTML renderer displays the uploaded text instead of the original captions rather than layering a second track on top:
  1. It watches for the `single.mpd` manifest response and parses it (via the shared helpers in `dash-ttml-utils.js`) to know the exact URLs of every STPP/TTML subtitle segment the player will fetch.
  2. When the player fetches one of those segment URLs (via `fetch` or `XMLHttpRequest`), the real response is still fetched first and its fragmented-MP4 `mdat` box is located. The segment's time window comes from the manifest (`$Time$`, duration and timescale), so it covers the whole segment even when the original captions are sparse or absent. That window is cross-checked against the embedded TTML's own `begin`/`end` timestamps whenever the segment has any; if they ever disagree, the injector falls back to windows derived from the original cues (and then cannot fill segments that have none).
  3. Uploaded cues overlapping that window are rebuilt into a new TTML document (same root/namespace as the original, only the `<p>` cues differ; a missing `<body>`/`<div>` is created), re-encoded into the `mdat` box, and the `moof > traf > trun` sample-size field is patched to match the new byte length.
  4. The rebuilt segment is returned to the player in place of the original, so the swap is invisible to it.

  This only works when a fragment holds exactly one sample and explicitly encodes a per-sample size in its `trun` box (the common case for DASH text tracks with variable-length cues); anything else (multi-sample fragments, `sidx`-indexed segments, fixed-size samples) is detected and left untouched so playback never breaks — it just means the original captions stay on screen for that fragment. Because this manipulates the exact binary segment format TV2 happens to serve, it is inherently fragile to upstream changes and is best verified live in the browser console (`[TV2 injector]` logs) after any TV2 Play player update.

  Subtitle segments the player buffered *before* the upload keep their original captions; seek (or wait for the buffer to roll over) after uploading.

## The way it works:
### DR TV (`dr.dk/drtv/`, `dr.dk/tv/`)

1. Watches network requests from DR TV pages whose URL path starts with `/drtv/` or `/tv/`.
2. Detects Akamai subtitle segment URLs (`drod*.akamaized.net`) matching `segment_<number>.vtt`.
3. Replaces `/subtitles/Foreign-` with `/subtitles/Foreign_HardOfHearing-` before generating subtitle downloads.
4. Extracts the base subtitle URL from the adjusted candidate.
5. Always fetches from `segment_0.vtt`, then `segment_1.vtt`, `segment_2.vtt`, and so on until a 4xx response marks the end. A 404/410 is taken as the end directly; for other 4xx responses (e.g. 403) the previous segment is fetched again, and if that is refused too, access was lost (e.g. an expired token) and extraction fails instead of producing a short file. Network errors, 408/429 and 5xx responses are retried up to three times; if a segment still fails, extraction stops with an error rather than producing a truncated file.
6. Combines successful segments into one `.vtt` file (dropping cues repeated across segment boundaries), then converts it to `.srt`.

### TV2 Play (`play.tv2.dk/afspil/`)

1. Watches network requests from TV2 Play pages whose URL path starts with `/afspil/`.
2. Detects the MPEG-DASH manifest request (`single.mpd`).
3. Hands the manifest URL to an offscreen document (`tv2-offscreen.js`, a JS port of `extract_dash_subtitles.py`) which the service worker uses because MV3 workers have no `DOMParser`.
4. The offscreen document parses the DASH manifest, downloads the STPP/TTML subtitle segments, extracts the embedded TTML, and builds a combined `.vtt`.
5. The service worker converts that VTT into `.srt`.

Both paths then show that subtitles were found, the output file name and a **Download SRT** button in the popup, and open a browser download prompt for the file. The file is named after the episode, using the page title that `subtitle-bridge.js` reports from the top frame.

## Changelog

### Chrome v1.5.0

- **SRT only for now.** The popup offers a single **Download SRT** button. The VTT file is still built; set `SHOW_VTT_DOWNLOAD` in `popup.js` to `true` to show its button again.
- **Files are named after the episode.** On TV2 Play the name comes from the player's episode heading and its season/episode label (e.g. `The Julekalender - 9. december - S01E09.srt`); on DR TV from the page title (e.g. `Borgen - Sæson 2 – Afsnit 3.srt`). If several "Sæson …, Episode …" labels are on the page (e.g. an episode list), the one in the player, next to the video, is used. The name is looked up again when you download, in case the heading was not showing when the file finished. Without a usable title the URL slug is used.
- **Toolbar badge.** The icon shows a green `✓` once a tab's subtitles are ready and a red `!` when extraction failed.
- **Try again.** A failed extraction can be rerun from the popup, from the subtitle URL or manifest it already found, without reloading the page.
- **Dialogue only.** An option next to the download button leaves out sound descriptions (`[musik]`, `(DØR SMÆKKER)`), upper-case speaker labels (`PETER:`) and music-note-only lines. It is applied when downloading, so it can be switched on or off for a file that is already finished. It works by pattern matching: a label is upper-case letters followed by a colon, so `KL. 12:00` and `TV2:` are kept, but a short upper-case word such as `OK:` at the start of a line is still treated as a speaker label.
- The download button and filename only appear once the subtitles are ready.
- A tab's result is cleared only when a new page loads in it, not when an iframe loads or the site rewrites the URL during playback (which used to make the download button disappear).
- Moving to another episode (reload, in-page navigation) while an extraction is still running no longer blocks the new episode: the old extraction's result is dropped, and nothing is stored for a tab closed mid-extraction.
- An extraction interrupted by a service-worker restart is restarted from the subtitle URL or manifest it had found when the popup is opened, instead of waiting for a request TV2 never repeats.
- A 401/403 partway through no longer passes as the end of the subtitles: DR checks whether the previous segment still loads (if not, access was lost and extraction fails), and TV2 fails instead of skipping the segment. Only 404/410 are skipped on TV2.

### Chrome v1.4.0

Renamed to **Tekstiv**. Finished subtitle files are no longer stored inside the per-tab status the popup polls, TV2 segments are fetched four at a time (with the same retry policy as DR, so a failed segment can no longer silently leave a gap), logging is controlled from a single `debug-config.js`, and the `tabs` permission is no longer requested.

Reloading a page now clears that tab's previous result or error, so a failed extraction can be retried; a TV2 extraction interrupted by a service-worker restart no longer stays stuck in "running". DR subtitle detection matches any `drod*.akamaized.net` host instead of only `drod22a`, and only listens for `segment_<n>.vtt` requests. The page hooks keep `XMLHttpRequest.DONE` and the other static constants intact, and no longer wrap Web Workers (which could break module workers). DR segment fetching retries transient failures (network errors, 408/429/5xx) instead of silently producing a truncated file, and drops cues repeated across segment boundaries. On TV2, uploaded subtitles are placed using each segment's time window from the manifest, so they also appear in stretches where the original track has no captions.

## Change the matched subtitle URL

If DR changes the subtitle CDN, edit `DR_SUBTITLE_HOST_RE` and `DR_SUBTITLE_REQUEST_FILTER` in `background.js`, plus the matching `host_permissions` entry in `manifest.json`. For TV2, the manifest is matched by `TV2_MPD_RE` (`single.mpd`); the CDN is covered by the `*://*.akamaized.net/*` host permission.

## Debug logs

Debug logging is controlled by one switch, `TEKSTIV_DEBUG` in `debug-config.js`, which every extension context loads. Set it to `false` to silence all logs.

- Page console: look for `[DR VTT hunter]`, `[DR VTT bridge]`, and (TV2 Play only) `[TV2 injector]` for the subtitle-replacement pipeline.
- Popup console: right-click the extension popup and inspect it, then look for `[DR VTT popup]`.
- Background console: open `edge://extensions`, find the extension, click the service worker inspect link, then look for `[DR VTT background]`.
- Offscreen (TV2) console: from the same service-worker inspect view or the extension's details, inspect the offscreen document and look for `[TV2 offscreen]`.

## Development

The extension has no build step; the files in the repository root are loaded as-is. Tests use Node's built-in runner, with jsdom for DOM parsing:

```sh
npm install
npm test
```

`tests/` covers DR segment stitching and retries, status/file storage, retrying failed extractions, episode file names, the toolbar badge, SRT/VTT conversion and the dialogue-only filter, the popup's button visibility, the TV2 offscreen extractor and the TV2 subtitle injector (using synthetic fragmented-MP4 TTML segments). `extract_dash_subtitles.py` is the standalone Python script the TV2 extractor was ported from; the extension does not use it.

## Contributions
Contributions and bug reports are very welcome. Feel free to report an issue, suggest improvements, or create a pull request to fix/improve anything.
