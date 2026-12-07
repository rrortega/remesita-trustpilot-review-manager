import { extractLogin, loginFailureMessage } from "../lib/auth.js";
import { appendAuthLog, buildAuthLogEntry, describeFetchError } from "../lib/auth-log.js";
import { handleStateMessage } from "../lib/bridge-state.js";
import { CONFIG } from "../lib/config.js";
import { mergeSyncedIds } from "../lib/batch.js";
import { ingestMany, ingestOne, remesitaUrls, reviewExternalId } from "../lib/ingest.js";
import { newestReviewSummary } from "../lib/new-reviews.js";
import { emptyProgress, extractSessionFromHeaders, appendDebug } from "../lib/observe.js";
import { mergeSession } from "../lib/session.js";
import { DEFAULT_SETTINGS, authIsUsable, mergeSettings, STORAGE_KEYS } from "../lib/settings.js";
import { deliveryErrorMessage, errorMessage, strings } from "../lib/strings.js";

const BUSY_MS = 10 * 60 * 1000;

/**
 * Content scripts cannot use chrome.storage.session until this runs.
 * Call it on every worker start, not only onInstalled. The content script
 * still routes session reads and writes through messages, because this
 * promise can resolve after the page has already tried storage.
 */
try {
  void chrome.storage.session.setAccessLevel({
    accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS"
  });
} catch {
  /* Messages to this worker are the path content scripts actually use. */
}

/**
 * Observational only. Registered at top level so Chrome delivers headers
 * while the service worker is asleep. extraHeaders is required to see
 * Authorization. The listener must not rewrite the request.
 */
try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        const extracted = extractSessionFromHeaders(details.url, details.requestHeaders);
        if (!extracted || (!extracted.authorization && !extracted.businessUnitId)) return;
        void persistObserved(extracted);
      } catch {
        /* observation must never throw into the network stack */
      }
    },
    { urls: ["https://api.trustpilot.com/*"] },
    ["requestHeaders", "extraHeaders"]
  );
} catch (error) {
  console.error("Trustpilot header listener was not installed", error);
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(STORAGE_KEYS.settings);
  if (!current[STORAGE_KEYS.settings]) {
    await chrome.storage.local.set({ [STORAGE_KEYS.settings]: DEFAULT_SETTINGS });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message?.type;
  if (type === "collect") {
    startCollect(message, _sender).then(sendResponse, (error) => {
      sendResponse({ ok: false, code: "NO_TAB", message: error?.message });
    });
    return true;
  }
  if (type === "stop") {
    stopCollect().then(sendResponse, (error) => sendResponse({ ok: false, message: error?.message }));
    return true;
  }
  if (type === "open-options") {
    chrome.runtime.openOptionsPage().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, message: error?.message })
    );
    return true;
  }
  if (type === "login") {
    login(message).then(sendResponse, (error) => {
      sendResponse({ ok: false, message: error?.message || "No se pudo conectar con Remesita." });
    });
    return true;
  }
  if (type === "logout") {
    logout().then(sendResponse, (error) => sendResponse({ ok: false, message: error?.message }));
    return true;
  }
  if (type === "commit-sync") {
    commitSync(message).then(sendResponse, (error) => sendResponse({ ok: false, message: error?.message }));
    return true;
  }
  if (type === "deliver") {
    deliverPending().then(sendResponse, (error) => {
      sendResponse({
        ok: false,
        handled: false,
        code: error?.code || "SEND",
        status: error?.status ?? null,
        text: error?.message
      });
    });
    return true;
  }
  if (type === "generate-reply") {
    generateReply(message).then(sendResponse, (error) => {
      sendResponse({
        ok: false,
        code: error?.code || "AI_REPLY",
        message: error?.message || "No se pudo generar la respuesta con IA."
      });
    });
    return true;
  }
  if (type === "sync-review-reply") {
    syncReviewReply(message).then(sendResponse, (error) => {
      sendResponse({
        ok: false,
        code: error?.code || "SEND",
        status: error?.status ?? null,
        message: error?.message || "No se pudo sincronizar la respuesta con Remesita."
      });
    });
    return true;
  }
  if (type === "state") {
    handleStateMessage(message, {
      sessionGet: (keys) => chrome.storage.session.get(keys),
      sessionSet: (values) => chrome.storage.session.set(values)
    }).then((response) => {
      if (message?.op === "set-new-reviews") {
        void updateActionBadge(message.detection);
      }
      sendResponse(response);
    }, (error) => {
      sendResponse({ ok: false, code: "MODULE", text: error?.message || "Error" });
    });
    return true;
  }
  return false;
});

async function persistObserved(extracted) {
  const current = await chrome.storage.session.get(STORAGE_KEYS.session);
  const next = mergeSession(current[STORAGE_KEYS.session], { ...extracted, via: "webRequest" });
  await chrome.storage.session.set({ [STORAGE_KEYS.session]: next });

  const stored = await chrome.storage.local.get(STORAGE_KEYS.settings);
  if (!mergeSettings(stored[STORAGE_KEYS.settings]).debug) return;
  const log = await chrome.storage.session.get(STORAGE_KEYS.debugLog);
  const entry = {
    at: new Date().toISOString(),
    via: "webRequest",
    kind: "capture",
    url: extracted.sampleUrl,
    hasAuthorization: extracted.hasAuthorization,
    businessUnitId: extracted.businessUnitId,
    method: "GET"
  };
  await chrome.storage.session.set({
    [STORAGE_KEYS.debugLog]: appendDebug(log[STORAGE_KEYS.debugLog], entry, CONFIG.debugLogCap)
  });
}

function pickTab(tabs) {
  const list = tabs || [];
  const onReviews = list.filter((tab) => {
    try {
      return new URL(tab.url).pathname.startsWith(CONFIG.trustpilot.reviewsPath);
    } catch {
      return false;
    }
  });
  return onReviews.find((tab) => tab.active) || onReviews[0] || list.find((tab) => tab.active) || list[0] || null;
}

async function isBusy() {
  const data = await chrome.storage.session.get([STORAGE_KEYS.collecting, STORAGE_KEYS.progress]);
  const collecting = data[STORAGE_KEYS.collecting];
  const progress = data[STORAGE_KEYS.progress];
  if (!collecting?.startedAt) return false;
  const age = Date.now() - Date.parse(collecting.startedAt);
  if (!Number.isFinite(age) || age > BUSY_MS) return false;
  const phase = progress?.phase;
  return phase === "collecting" || phase === "sending" || phase == null;
}

async function readAuth() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.auth);
  const auth = stored[STORAGE_KEYS.auth];
  if (!authIsUsable(auth)) {
    if (auth?.token) await chrome.storage.local.remove(STORAGE_KEYS.auth);
    return null;
  }
  return auth;
}

function headerMap(headers) {
  const out = {};
  if (headers && typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      out[key] = value;
    });
  }
  return out;
}

async function pushAuthLog(entry) {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.authLog);
  await chrome.storage.local.set({
    [STORAGE_KEYS.authLog]: appendAuthLog(stored[STORAGE_KEYS.authLog], entry)
  });
}

async function login(message) {
  const identifier = String(message?.identifier || "").trim();
  const password = String(message?.password || "");
  const totp = String(message?.totp || "").trim();
  const source = message?.source || "service worker";
  const url = remesitaUrls().login;
  const requestHeaders = { "Content-Type": "application/json" };
  const requestBody = { identifier, password, totp };
  const started = Date.now();

  const record = async (extra) => {
    await pushAuthLog(buildAuthLogEntry({
      source,
      url,
      method: "POST",
      requestHeaders,
      requestBody,
      elapsedMs: Date.now() - started,
      ...extra
    }));
  };

  if (!identifier || !password || !/^\d{6}$/.test(totp)) {
    await record({
      error: { name: "ValidationError", message: "Faltan usuario, contraseña o un OTP de 6 dígitos." }
    });
    return { ok: false, message: "Escribe usuario, contraseña y un OTP de 6 dígitos." };
  }

  let response;
  let text = "";
  try {
    response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      headers: requestHeaders,
      body: JSON.stringify(requestBody)
    });
    text = await response.text();
  } catch (error) {
    const described = describeFetchError(error);
    await record({ error });
    const hint = described.hint ? ` ${described.hint}` : "";
    return { ok: false, message: `${described.name}: ${described.message}.${hint}` };
  }

  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const extracted = extractLogin(body, Date.now(), response.headers);
  await record({
    response: {
      status: response.status,
      statusText: response.statusText,
      headers: headerMap(response.headers),
      text
    },
    tokenField: extracted.field
  });
  if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 429) {
    return { ok: false, message: loginFailureMessage(response.status, null, body) };
  }
  if (!response.ok) {
    return { ok: false, message: `Remesita respondió con error (HTTP ${response.status}).` };
  }
  if (!extracted.ok) {
    return { ok: false, message: loginFailureMessage(null, extracted.keys, body) };
  }
  await chrome.storage.local.set({
    [STORAGE_KEYS.auth]: {
      token: extracted.token,
      identifier,
      expiresAt: extracted.expiresAt,
      user: extracted.user
    }
  });
  return { ok: true, identifier, expiresAt: extracted.expiresAt };
}

async function updateActionBadge(detection) {
  try {
    if (!chrome.action?.setBadgeText) return;
    if (detection?.status === "new" && Number(detection.newCount) > 0) {
      const text = detection.hasMore ? `${detection.newCount}+` : String(detection.newCount);
      await chrome.action.setBadgeBackgroundColor({ color: "#00677e" });
      if (typeof chrome.action.setBadgeTextColor === "function") {
        await chrome.action.setBadgeTextColor({ color: "#ffffff" });
      }
      await chrome.action.setBadgeText({ text });
      return;
    }
    await chrome.action.setBadgeText({ text: "" });
  } catch {
    /* ignore badge errors */
  }
}

async function generateReply(message) {
  const auth = await readAuth();
  if (!auth?.token) {
    return { ok: false, code: "LOGIN_REQUIRED", message: errorMessage("LOGIN_REQUIRED") };
  }
  const text = String(message?.text || "").trim();
  const authorName = String(message?.authorName || "").trim();
  if (!text) {
    return { ok: false, code: "VALIDATION", message: "La reseña no tiene texto para responder." };
  }

  let response;
  let rawText = "";
  try {
    response = await fetch(remesitaUrls().respond, {
      method: "POST",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${auth.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ authorName, text })
    });
    rawText = await response.text();
  } catch (error) {
    return {
      ok: false,
      code: "NETWORK",
      message: error?.message || "No se pudo conectar con Remesita."
    };
  }

  let body = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = null;
  }

  if (response.status === 401 || response.status === 403) {
    if (response.status === 401) await chrome.storage.local.remove(STORAGE_KEYS.auth);
    return {
      ok: false,
      code: "AUTH",
      status: response.status,
      message: body?.error?.message || errorMessage("REMESITA_AUTH")
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      code: "HTTP",
      status: response.status,
      message: body?.error?.message || `Remesita respondió con error (HTTP ${response.status}).`
    };
  }

  const replyText = String(body?.text ?? body?.data?.text ?? "").trim();
  if (!replyText) {
    return {
      ok: false,
      code: "SHAPE",
      message: "Remesita no devolvió texto de respuesta."
    };
  }

  return { ok: true, text: replyText };
}

async function syncReviewReply(message) {
  const auth = await readAuth();
  if (!auth?.token) {
    return { ok: false, code: "LOGIN_REQUIRED", message: errorMessage("LOGIN_REQUIRED") };
  }
  const review = message?.review;
  if (!review?.id) {
    return { ok: false, code: "VALIDATION", message: "Falta el ID de la review para sincronizar." };
  }
  try {
    const result = await ingestOne({
      review,
      token: auth.token,
      enqueueAnalysis: false,
      url: remesitaUrls().ingest,
      fetchImpl: (...args) => fetch(...args)
    });
    return { ok: true, outcome: result.outcome, status: result.status };
  } catch (error) {
    if (error?.code === "AUTH") {
      await chrome.storage.local.remove(STORAGE_KEYS.auth);
    }
    return {
      ok: false,
      code: error?.code || "SEND",
      status: error?.status ?? null,
      message: error?.message || "No se pudo sincronizar la respuesta con Remesita."
    };
  }
}

async function logout() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.auth);
  const auth = stored[STORAGE_KEYS.auth];
  if (auth?.token) {
    try {
      await fetch(remesitaUrls().logout, {
        method: "POST",
        credentials: "omit",
        headers: {
          authorization: `Bearer ${auth.token}`
        }
      });
    } catch {
      /* Ignore network errors on best-effort token revocation. */
    }
  }
  await chrome.storage.local.remove(STORAGE_KEYS.auth);
  return { ok: true };
}

async function startCollect(message, sender = null) {
  const send = message?.send !== false;
  const onlyNew = Boolean(message?.onlyNew);
  if (send && !(await readAuth())) {
    return { ok: false, code: "LOGIN_REQUIRED", message: errorMessage("LOGIN_REQUIRED") };
  }
  if (await isBusy()) return { ok: false, code: "BUSY" };
  let tab = null;
  if (sender?.tab?.id && sender.tab.url?.startsWith(CONFIG.trustpilot.appOrigin)) {
    tab = sender.tab;
  } else {
    const tabs = await chrome.tabs.query({ url: `${CONFIG.trustpilot.appOrigin}/*` });
    tab = pickTab(tabs);
  }
  if (!tab?.id) return { ok: false, code: "NO_TAB" };

  const startedAt = new Date().toISOString();
  await chrome.storage.session.set({
    [STORAGE_KEYS.cancelRequested]: false,
    [STORAGE_KEYS.collecting]: { startedAt, tabId: tab.id },
    [STORAGE_KEYS.progress]: emptyProgress({
      phase: "collecting",
      startedAt,
      message: strings.popup.connecting
    })
  });

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["src/injected/page-bridge.js"],
      world: "MAIN"
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["src/content/content-script.js"]
    });
    await chrome.tabs.sendMessage(tab.id, { type: "start-collect", send, onlyNew });
    return { ok: true, started: true };
  } catch (error) {
    await chrome.storage.session.set({
      [STORAGE_KEYS.collecting]: null,
      [STORAGE_KEYS.progress]: emptyProgress({
        phase: "error",
        errors: 1,
        message: errorMessage("NO_TAB"),
        detail: error?.message || "",
        startedAt,
        finishedAt: new Date().toISOString()
      })
    });
    return { ok: false, code: "NO_TAB" };
  }
}

async function stopCollect() {
  const data = await chrome.storage.session.get(STORAGE_KEYS.progress);
  const previous = data[STORAGE_KEYS.progress] || emptyProgress();
  await chrome.storage.session.set({
    [STORAGE_KEYS.cancelRequested]: true,
    [STORAGE_KEYS.collecting]: null,
    [STORAGE_KEYS.progress]: {
      ...previous,
      phase: "stopped",
      message: errorMessage("CANCELLED"),
      finishedAt: new Date().toISOString()
    }
  });
  return { ok: true };
}

function progressCounts(counts) {
  return {
    sent: counts.sent || 0,
    duplicates: counts.duplicates || 0,
    failed: counts.failed || 0,
    sending: counts.sending || 0,
    pending: counts.pending || 0
  };
}

async function deliverPending() {
  const stored = await chrome.storage.session.get([
    STORAGE_KEYS.lastExport,
    STORAGE_KEYS.pendingDelivery,
    STORAGE_KEYS.progress
  ]);
  const pending = stored[STORAGE_KEYS.pendingDelivery];
  const payload = stored[STORAGE_KEYS.lastExport];
  const reviews = payload?.reviews || [];
  if (!pending || !reviews.length) {
    return { ok: false, code: "NOTHING_PENDING", handled: false };
  }

  const auth = await readAuth();
  const previous = stored[STORAGE_KEYS.progress] || emptyProgress();
  const settings = mergeSettings((await chrome.storage.local.get(STORAGE_KEYS.settings))[STORAGE_KEYS.settings]);
  if (!auth) {
    await chrome.storage.session.set({
      [STORAGE_KEYS.collecting]: null,
      [STORAGE_KEYS.progress]: {
        ...previous,
        phase: "error",
        canRetry: true,
        errors: 1,
        message: errorMessage("LOGIN_REQUIRED"),
        detail: strings.popup.deliveryDetail,
        finishedAt: new Date().toISOString()
      }
    });
    return { ok: false, handled: true, code: "LOGIN_REQUIRED" };
  }

  const initialStatuses = { ...(pending.statuses || {}) };
  for (const review of reviews) {
    const id = reviewExternalId(review);
    if (id && !initialStatuses[id]) initialStatuses[id] = "pending";
  }

  await chrome.storage.session.set({
    [STORAGE_KEYS.cancelRequested]: false,
    [STORAGE_KEYS.progress]: {
      ...previous,
      phase: "sending",
      canRetry: false,
      reviewsCollected: reviews.length,
      reviewStatuses: initialStatuses,
      message: "Enviando reviews a Remesita…",
      detail: ""
    }
  });

  const result = await ingestMany({
    reviews,
    statuses: initialStatuses,
    token: auth.token,
    enqueueAnalysis: settings.enqueueAnalysis !== false,
    concurrency: CONFIG.remesita.concurrency,
    url: remesitaUrls().ingest,
    fetchImpl: (...args) => fetch(...args),
    shouldStop: async () => {
      const flag = await chrome.storage.session.get(STORAGE_KEYS.cancelRequested);
      return Boolean(flag[STORAGE_KEYS.cancelRequested]);
    },
    onProgress: async (snapshot) => {
      await chrome.storage.session.set({
        [STORAGE_KEYS.pendingDelivery]: { ...pending, statuses: snapshot.statuses },
        [STORAGE_KEYS.progress]: {
          ...previous,
          phase: "sending",
          canRetry: false,
          source: pending.source || previous.source || null,
          pages: pending.pages ?? previous.pages ?? 0,
          total: pending.total ?? previous.total ?? null,
          reviewsCollected: reviews.length,
          reviewStatuses: snapshot.statuses,
          ...progressCounts(snapshot),
          message: `Enviadas ${snapshot.sent} · duplicadas ${snapshot.duplicates} · pendientes ${snapshot.pending}`
        }
      });
    }
  });

  const finishedIds = Object.entries(result.statuses || {})
    .filter(([, status]) => status === "sent" || status === "duplicate")
    .map(([id]) => id);
  if (finishedIds.length) {
    const local = await chrome.storage.local.get(STORAGE_KEYS.syncedIds);
    await chrome.storage.local.set({
      [STORAGE_KEYS.syncedIds]: mergeSyncedIds(
        local[STORAGE_KEYS.syncedIds],
        finishedIds.map((id) => ({ id })),
        CONFIG.syncedIdCap
      )
    });
  }

  const base = {
    ...previous,
    source: pending.source || previous.source || null,
    pages: pending.pages ?? previous.pages ?? 0,
    total: pending.total ?? previous.total ?? null,
    reviewsCollected: reviews.length,
    reviewStatuses: result.statuses,
    ...progressCounts(result),
    finishedAt: new Date().toISOString()
  };

  if (result.code === "AUTH") {
    await chrome.storage.local.remove(STORAGE_KEYS.auth);
    await chrome.storage.session.set({
      [STORAGE_KEYS.collecting]: null,
      [STORAGE_KEYS.pendingDelivery]: { ...pending, statuses: result.statuses },
      [STORAGE_KEYS.progress]: {
        ...base,
        phase: "error",
        errors: 1,
        canRetry: true,
        message: errorMessage("REMESITA_AUTH"),
        detail: strings.popup.deliveryDetail
      }
    });
    return { ok: false, handled: true, code: "AUTH", status: result.status ?? 401 };
  }

  if (!result.ok) {
    const cancelled = result.code === "CANCELLED";
    await chrome.storage.session.set({
      [STORAGE_KEYS.collecting]: null,
      [STORAGE_KEYS.pendingDelivery]: { ...pending, statuses: result.statuses },
      [STORAGE_KEYS.progress]: {
        ...base,
        phase: cancelled ? "stopped" : "error",
        errors: cancelled ? 0 : result.failed || 1,
        canRetry: true,
        message: cancelled ? errorMessage("CANCELLED") : deliveryErrorMessage({ code: result.code }),
        detail: strings.popup.deliveryDetail
      }
    });
    return { ok: false, handled: true, code: cancelled ? "CANCELLED" : "DELIVERY" };
  }

  const newest = newestReviewSummary(reviews);
  await commitSync({
    businessUnitId: pending.businessUnit,
    newestCreatedAt: newest?.createdAt ?? null,
    newestReviewId: newest?.id ?? null,
    newestAuthor: newest?.author ?? null,
    newestStars: newest?.stars ?? null,
    newestTitle: newest?.title ?? null,
    sentCount: result.sent + result.duplicates
  });
  await chrome.storage.session.set({
    [STORAGE_KEYS.collecting]: null,
    [STORAGE_KEYS.pendingDelivery]: null,
    [STORAGE_KEYS.newReviews]: null,
    [STORAGE_KEYS.progress]: {
      ...base,
      phase: "done",
      errors: 0,
      canRetry: false,
      message: `Listo. ${result.sent} enviadas a Remesita${result.duplicates ? ` · ${result.duplicates} ya existían` : ""}.`,
      detail: ""
    }
  });
  await updateActionBadge(null);
  return { ok: true, handled: true };
}

function laterCursor(previous, incoming) {
  const previousTime = Date.parse(previous?.newestCreatedAt ?? "");
  const incomingTime = Date.parse(incoming?.newestCreatedAt ?? "");
  const previousOk = !Number.isNaN(previousTime);
  const incomingOk = !Number.isNaN(incomingTime);
  if (incomingOk && (!previousOk || incomingTime >= previousTime)) return incoming;
  if (previousOk) return previous;
  if (incoming?.newestReviewId && !previous?.newestReviewId) return incoming;
  return previous?.newestReviewId ? previous : (incoming || previous || {});
}

async function commitSync(message) {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.lastSync);
  const previous = stored[STORAGE_KEYS.lastSync] || {};
  const incoming = {
    newestCreatedAt: message.newestCreatedAt || null,
    newestReviewId: message.newestReviewId || null,
    newestAuthor: message.newestAuthor || null,
    newestStars: message.newestStars ?? null,
    newestTitle: message.newestTitle || null
  };
  const cursor = laterCursor(previous, incoming);
  await chrome.storage.local.set({
    [STORAGE_KEYS.lastSync]: {
      at: new Date().toISOString(),
      businessUnitId: message.businessUnitId || previous.businessUnitId || null,
      newestCreatedAt: cursor.newestCreatedAt || null,
      newestReviewId: cursor.newestReviewId || null,
      newestAuthor: cursor.newestAuthor || null,
      newestStars: cursor.newestStars ?? null,
      newestTitle: cursor.newestTitle || null,
      status: "ok",
      sentCount: Number(message.sentCount) > 0 ? Number(message.sentCount) : Number(previous.sentCount ?? 0)
    }
  });
  return { ok: true };
}
