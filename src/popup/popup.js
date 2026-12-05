import { canStartCollection, downloadReady } from "../lib/collect-mode.js";
import { errorMessage, strings } from "../lib/strings.js";
import { hasSession, tokenHint } from "../lib/session.js";
import { STORAGE_KEYS, authIsUsable } from "../lib/settings.js";

const statusEl = document.querySelector("#status");
const detailEl = document.querySelector("#detail");
const sentEl = document.querySelector("#sent");
const duplicatesEl = document.querySelector("#duplicates");
const failedEl = document.querySelector("#failed");
const pendingEl = document.querySelector("#pending");
const collectBtn = document.querySelector("#collect");
const collectOnlyBtn = document.querySelector("#collect-only");
const stopBtn = document.querySelector("#stop");
const retryBtn = document.querySelector("#retry");
const downloadBtn = document.querySelector("#download");
const optionsBtn = document.querySelector("#options");
const sessionEl = document.querySelector("#session");
const bar = document.querySelector("#bar");
const barFill = document.querySelector("#bar-fill");
const authGate = document.querySelector("#auth-gate");
const goOptionsBtn = document.querySelector("#go-options");
const workspace = document.querySelector("#workspace");
const account = document.querySelector("#account");
const who = document.querySelector("#who");
const logoutBtn = document.querySelector("#logout");

let lastExport = null;
let loggedIn = false;

function toneFor(phase) {
  if (phase === "error") return "error";
  if (phase === "done") return "ok";
  if (phase === "stopped") return "warn";
  return "neutral";
}

function canRetryDelivery(progress, pending, exportPayload) {
  const phase = progress?.phase || "idle";
  if (!loggedIn || phase === "collecting" || phase === "sending") return false;
  if (!pending?.statuses || !exportPayload?.reviews?.length) return false;
  return exportPayload.reviews.some((review) => {
    const state = pending.statuses[review.id];
    return state !== "sent" && state !== "duplicate";
  });
}

function render(progress, session, exportPayload, pending, auth) {
  loggedIn = authIsUsable(auth);
  const phase = progress?.phase || "idle";
  const running = phase === "collecting" || phase === "sending";
  authGate.hidden = loggedIn;
  workspace.hidden = !loggedIn;
  optionsBtn.hidden = !loggedIn;
  account.hidden = !loggedIn;
  who.textContent = loggedIn ? `Sesión de ${auth.identifier || "Remesita"}` : "";
  statusEl.textContent = progress?.message || (loggedIn ? strings.popup.idle : strings.popup.signedOut);
  statusEl.dataset.tone = toneFor(phase);
  detailEl.textContent = progress?.detail || "";
  sentEl.textContent = String(progress?.sent ?? 0);
  duplicatesEl.textContent = String(progress?.duplicates ?? 0);
  failedEl.textContent = String(progress?.failed ?? 0);
  pendingEl.textContent = String(progress?.pending ?? 0);
  collectBtn.disabled = !canStartCollection({ send: true, loggedIn, running });
  collectOnlyBtn.disabled = !canStartCollection({ send: false, loggedIn, running });
  stopBtn.hidden = !running;
  retryBtn.hidden = !canRetryDelivery(progress, pending, exportPayload);
  lastExport = exportPayload;
  downloadBtn.disabled = !downloadReady(exportPayload);

  const total = Number(progress?.total);
  const collected = Number(progress?.reviewsCollected ?? 0);
  if (running) {
    bar.hidden = false;
    if (Number.isFinite(total) && total > 0) {
      bar.dataset.indeterminate = "false";
      barFill.style.width = `${Math.min(100, Math.round((collected / total) * 100))}%`;
    } else {
      bar.dataset.indeterminate = "true";
      barFill.style.width = "";
    }
  } else {
    bar.hidden = true;
  }

  if (hasSession(session)) {
    sessionEl.textContent = `${strings.popup.tokenReady} ${tokenHint(session.authorization) || ""}`.trim();
  } else {
    sessionEl.textContent = strings.popup.noToken;
  }
}

async function refresh() {
  const sessionData = await chrome.storage.session.get([
    STORAGE_KEYS.progress,
    STORAGE_KEYS.session,
    STORAGE_KEYS.lastExport,
    STORAGE_KEYS.pendingDelivery
  ]);
  const localData = await chrome.storage.local.get(STORAGE_KEYS.auth);
  render(
    sessionData[STORAGE_KEYS.progress],
    sessionData[STORAGE_KEYS.session],
    sessionData[STORAGE_KEYS.lastExport],
    sessionData[STORAGE_KEYS.pendingDelivery],
    localData[STORAGE_KEYS.auth]
  );
}

goOptionsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

logoutBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "logout" });
  await refresh();
});

async function startCollection(send) {
  collectBtn.disabled = true;
  collectOnlyBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "collect", send });
    if (!response?.ok) {
      statusEl.dataset.tone = "error";
      statusEl.textContent = response?.text || errorMessage(response?.code || "NO_TAB");
      await refresh();
    }
  } catch (error) {
    statusEl.dataset.tone = "error";
    statusEl.textContent = error?.message || errorMessage("MODULE");
    await refresh();
  }
}

collectBtn.addEventListener("click", () => {
  if (!loggedIn) {
    statusEl.dataset.tone = "error";
    statusEl.textContent = errorMessage("LOGIN_REQUIRED");
    return;
  }
  void startCollection(true);
});

collectOnlyBtn.addEventListener("click", () => {
  void startCollection(false);
});

stopBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "stop" });
});

retryBtn.addEventListener("click", async () => {
  retryBtn.disabled = true;
  collectBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "deliver" });
    if (!response?.ok && !response?.handled) {
      statusEl.dataset.tone = "error";
      statusEl.textContent = response?.text || errorMessage(response?.code || "SEND");
    }
  } catch (error) {
    statusEl.dataset.tone = "error";
    statusEl.textContent = error?.message || errorMessage("SEND");
  } finally {
    retryBtn.disabled = false;
    await refresh();
  }
});

downloadBtn.addEventListener("click", async () => {
  if (!lastExport?.reviews?.length) {
    statusEl.textContent = strings.popup.downloadEmpty;
    return;
  }
  const json = JSON.stringify(lastExport, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `trustpilot-reviews-${stamp}.json`;
  try {
    await chrome.downloads.download({ url, filename, saveAs: false });
  } catch {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 15000);
});

optionsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" || (area === "local" && changes[STORAGE_KEYS.auth])) void refresh();
});

void refresh();
