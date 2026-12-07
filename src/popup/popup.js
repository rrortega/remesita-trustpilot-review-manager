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
const newReviewsBanner = document.querySelector("#new-reviews-banner");
const lastReviewEl = document.querySelector("#last-review");

const reviewDate = new Intl.DateTimeFormat("es-MX", { dateStyle: "medium" });

let lastExport = null;
let loggedIn = false;
let authPromptRequested = false;

function toneFor(phase) {
  if (phase === "error") return "error";
  if (phase === "done") return "ok";
  if (phase === "stopped") return "warn";
  return "neutral";
}

function canRetryDelivery(progress, pending, exportPayload) {
  const phase = progress?.phase || "idle";
  if (phase === "collecting" || phase === "sending") return false;
  if (!pending?.statuses || !exportPayload?.reviews?.length) return false;
  return exportPayload.reviews.some((review) => {
    const state = pending.statuses[review.id];
    return state !== "sent" && state !== "duplicate";
  });
}

function formatLastReview(sync) {
  if (!sync?.newestReviewId && !sync?.newestCreatedAt) return "";
  const parts = [];
  if (sync.newestStars != null) parts.push(`★ ${sync.newestStars}`);
  if (sync.newestAuthor) parts.push(sync.newestAuthor);
  if (sync.newestCreatedAt) {
    const time = Date.parse(sync.newestCreatedAt);
    if (!Number.isNaN(time)) parts.push(reviewDate.format(new Date(time)));
  }
  if (!parts.length && sync.newestReviewId) parts.push(`ID ${sync.newestReviewId}`);
  return parts.length ? `Última recolectada: ${parts.join(" · ")}` : "";
}

function render(progress, session, exportPayload, pending, auth, newReviews, lastSync) {
  loggedIn = authIsUsable(auth);
  if (loggedIn) {
    authPromptRequested = false;
  }
  const phase = progress?.phase || "idle";
  const running = phase === "collecting" || phase === "sending";
  authGate.hidden = loggedIn || !authPromptRequested;
  workspace.hidden = false;
  optionsBtn.hidden = false;
  account.hidden = false;
  who.textContent = loggedIn ? `Sesión de ${auth.identifier || "Remesita"}` : "Sin sesión en Remesita (modo local)";
  logoutBtn.textContent = loggedIn ? "Cerrar sesión" : "Iniciar sesión";

  if (newReviews?.status === "new" && Number(newReviews.newCount) > 0) {
    const countLabel = newReviews.hasMore
      ? `${newReviews.newCount}+`
      : String(newReviews.newCount);
    const noun = newReviews.newCount === 1 && !newReviews.hasMore ? "review nueva" : "reviews nuevas";
    newReviewsBanner.textContent = `¡Hay ${countLabel} ${noun} en Trustpilot!`;
    newReviewsBanner.hidden = false;
  } else {
    newReviewsBanner.hidden = true;
    newReviewsBanner.textContent = "";
  }

  const lastReviewText = formatLastReview(lastSync);
  lastReviewEl.textContent = lastReviewText;
  lastReviewEl.hidden = !lastReviewText;

  statusEl.textContent = progress?.message || (loggedIn ? strings.popup.idle : strings.popup.signedOut);
  statusEl.dataset.tone = toneFor(phase);
  detailEl.textContent = progress?.detail || "";
  sentEl.textContent = String(progress?.sent ?? 0);
  duplicatesEl.textContent = String(progress?.duplicates ?? 0);
  failedEl.textContent = String(progress?.failed ?? 0);
  pendingEl.textContent = String(progress?.pending ?? 0);
  collectBtn.disabled = running;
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
    STORAGE_KEYS.pendingDelivery,
    STORAGE_KEYS.newReviews
  ]);
  const localData = await chrome.storage.local.get([
    STORAGE_KEYS.auth,
    STORAGE_KEYS.lastSync
  ]);
  render(
    sessionData[STORAGE_KEYS.progress],
    sessionData[STORAGE_KEYS.session],
    sessionData[STORAGE_KEYS.lastExport],
    sessionData[STORAGE_KEYS.pendingDelivery],
    localData[STORAGE_KEYS.auth],
    sessionData[STORAGE_KEYS.newReviews],
    localData[STORAGE_KEYS.lastSync]
  );
}

goOptionsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

logoutBtn.addEventListener("click", async () => {
  if (!loggedIn) {
    chrome.runtime.openOptionsPage();
    return;
  }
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
    authPromptRequested = true;
    authGate.hidden = false;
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
  if (!loggedIn) {
    authPromptRequested = true;
    authGate.hidden = false;
    statusEl.dataset.tone = "error";
    statusEl.textContent = errorMessage("LOGIN_REQUIRED");
    return;
  }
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
  if (
    area === "session"
    || (area === "local" && (changes[STORAGE_KEYS.auth] || changes[STORAGE_KEYS.lastSync]))
  ) {
    void refresh();
  }
});

void refresh();
