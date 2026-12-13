const statusEl = document.getElementById("status");
const actionsEl = document.getElementById("actions");
const downloadVttButton = document.getElementById("download-vtt");
const downloadSrtButton = document.getElementById("download-srt");
const retryButton = document.getElementById("retry");
const dialogueOnlyRow = document.getElementById("dialogue-only-row");
const dialogueOnlyBox = document.getElementById("dialogue-only");
const uploadBtn = document.getElementById("upload-btn");
const injectFile = document.getElementById("inject-file");
const uploadHint = document.getElementById("upload-hint");
const DEBUG = globalThis.TEKSTIV_DEBUG === true; // set in debug-config.js
// VTT download is switched off for now: only the SRT button and filename are
// shown. Set to true to bring the VTT button back (the background still
// builds both files).
const SHOW_VTT_DOWNLOAD = false;
downloadVttButton.hidden = !SHOW_VTT_DOWNLOAD;
let pollTimer = null;

function debug(...args) {
  if (DEBUG) console.log("[DR VTT popup]", ...args);
}

function warn(...args) {
  if (DEBUG) console.warn("[DR VTT popup]", ...args);
}

function sendMessage(message) {
  debug("sending message", message);
  return new Promise(resolve => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        warn("message failed", {
          type: message.type,
          error: chrome.runtime.lastError.message
        });
        resolve({ state: "error", error: chrome.runtime.lastError.message, messageFailed: true });
        return;
      }

      debug("received response", { type: message.type, response });
      resolve(response);
    });
  });
}

// True once the finished subtitle files exist and can be downloaded. The
// filenames and the download buttons are only shown in this state.
function isDownloadable(status) {
  return ["ready", "downloaded"].includes(status?.state) && status.hasFiles === true;
}

function render(status) {
  debug("render", status);
  actionsEl.hidden = true;
  dialogueOnlyRow.hidden = true;
  retryButton.hidden = true;
  retryButton.disabled = false;
  downloadVttButton.disabled = false;
  downloadSrtButton.disabled = false;
  downloadVttButton.textContent = "Download VTT";
  downloadSrtButton.textContent = "Download SRT";

  if (!status || status.state === "idle" || status.state === "looking") {
    statusEl.innerHTML = renderPanel({
      tone: "waiting",
      spinning: true,
      title: "Looking for subtitles",
      subtitle: "Start or seek playback if nothing happens.",
      status
    });
    return;
  }

  if (status.state === "found") {
    statusEl.innerHTML = renderPanel({
      tone: "active",
      spinning: true,
      title: "Subtitles found",
      subtitle: "Preparing download files.",
      status
    });
    return;
  }

  if (status.state === "running") {
    statusEl.innerHTML = renderPanel({
      tone: "active",
      spinning: true,
      title: "Subtitles found",
      subtitle: status.segmentTotal ? `Fetching subtitle segments: ${status.segmentCount || 0} / ${status.segmentTotal}` : "Preparing download files.",
      status
    });
    return;
  }

  if (status.state === "ready") {
    statusEl.innerHTML = renderPanel({
      tone: "success",
      title: "Subtitles found",
      subtitle: "Ready to download.",
      status
    });
    showDownloadButtons(status);
    return;
  }

  if (status.state === "downloaded") {
    statusEl.innerHTML = renderPanel({
      tone: "success",
      title: "Subtitles found",
      subtitle: "Ready to download.",
      status
    });
    showDownloadButtons(status);
    return;
  }

  if (status.state === "error") {
    // Errors after a capture attempt stick until retried or the page reloads.
    // Those have a candidate URL that the background can fetch again.
    const canRetry = Boolean(status.candidateUrl);
    statusEl.innerHTML = renderPanel({
      tone: "error",
      title: "Could not make subtitle file",
      subtitle: (status.error || "Something went wrong.") + (canRetry ? " Try again, or reload the page." : ""),
      status
    });
    retryButton.hidden = !canRetry;
    return;
  }

  statusEl.textContent = JSON.stringify(status, null, 2);
}

function renderPanel({ tone, spinning = false, title, subtitle, status = {} }) {
  const icon = spinning
    ? `<span class="spinner"></span>`
    : `<span class="dot dot-${tone}"></span>`;

  return `
    <div class="status-line">
      ${icon}
      <div>
        <div class="status-title">${escapeHtml(title)}</div>
        <div class="muted">${escapeHtml(subtitle)}</div>
      </div>
    </div>
    ${renderMeta(status)}
  `;
}

function renderMeta(status) {
  if (!isDownloadable(status)) return "";
  const rows = [];

  if (SHOW_VTT_DOWNLOAD && status.filename) {
    rows.push(["VTT", status.filename]);
  }

  if (status.srtFilename) {
    rows.push(["SRT", status.srtFilename]);
  }

  if (!rows.length) return "";

  return `
    <div class="meta">
      ${rows.map(([label, value]) => `
        <div class="meta-row">
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(value)}</strong>
        </div>
      `).join("")}
    </div>
  `;
}

function showDownloadButtons(status) {
  if (!isDownloadable(status)) return;
  actionsEl.hidden = false;
  dialogueOnlyRow.hidden = false;

  if (status.lastDownloadedFormat === "vtt") {
    downloadVttButton.textContent = "VTT again";
  }

  if (status.lastDownloadedFormat === "srt") {
    downloadSrtButton.textContent = "SRT again";
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

async function refresh() {
  debug("polling status");
  const status = await sendMessage({ type: "GET_STATUS" });
  // A failed poll (e.g. the service worker restarting) says nothing about the
  // tab; keep showing the last status instead of flashing an error and hiding
  // the download buttons. The next poll will catch up.
  if (status?.messageFailed) return;
  render(status);
}

async function init() {
  debug("popup opened");
  const stored = await chrome.storage.local.get("dialogueOnly");
  dialogueOnlyBox.checked = stored.dialogueOnly === true;
  render(await sendMessage({ type: "START_LOOKING" }));
  pollTimer = setInterval(refresh, 700);
}

downloadVttButton.addEventListener("click", async () => {
  debug("download VTT button clicked");
  downloadVttButton.disabled = true;
  statusEl.textContent = "Starting VTT download...";
  render(await sendMessage({ type: "DOWNLOAD_READY_FILE", format: "vtt" }));
});

downloadSrtButton.addEventListener("click", async () => {
  debug("download SRT button clicked");
  downloadSrtButton.disabled = true;
  statusEl.textContent = "Starting SRT download...";
  render(await sendMessage({ type: "DOWNLOAD_READY_FILE", format: "srt" }));
});

retryButton.addEventListener("click", async () => {
  debug("retry button clicked");
  retryButton.disabled = true;
  render(await sendMessage({ type: "RETRY_EXTRACTION" }));
});

// Read by the background when a download is requested, so it applies to
// files that are already finished too.
dialogueOnlyBox.addEventListener("change", () => {
  chrome.storage.local.set({ dialogueOnly: dialogueOnlyBox.checked });
});

uploadBtn.addEventListener("click", () => injectFile.click());

injectFile.addEventListener("change", async () => {
  const file = injectFile.files[0];
  if (!file) return;

  uploadBtn.disabled = true;
  uploadBtn.textContent = "Processing…";
  uploadHint.textContent = file.name;

  try {
    const content = await file.text();
    const format = file.name.toLowerCase().endsWith(".srt") ? "srt" : "vtt";
    render(await sendMessage({ type: "UPLOAD_SUBTITLE_FILE", content, format, filename: file.name }));
  } catch (err) {
    warn("upload failed", err);
    render({ state: "error", error: err?.message || "Failed to read file." });
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.textContent = "Choose…";
    injectFile.value = "";
  }
});

window.addEventListener("unload", () => {
  debug("popup closing");
  if (pollTimer) clearInterval(pollTimer);
});

init();
