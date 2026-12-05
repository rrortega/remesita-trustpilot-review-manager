import { CONFIG } from "./config.js";
import { appendDebug, emptyProgress } from "./observe.js";
import { mergeSession } from "./session.js";
import { STORAGE_KEYS } from "./settings.js";
import { errorMessage } from "./strings.js";

/**
 * Session storage is not available in content scripts unless the worker has
 * opened it to untrusted contexts, and that grant can race the first call.
 * Content scripts send these ops to the service worker instead.
 */
export async function handleStateMessage(message, { sessionGet, sessionSet, now = () => new Date().toISOString() }) {
  const op = message?.op;
  if (op === "read-session") {
    const data = await sessionGet(STORAGE_KEYS.session);
    return { ok: true, session: data[STORAGE_KEYS.session] || null };
  }

  if (op === "merge-session") {
    const data = await sessionGet(STORAGE_KEYS.session);
    const next = mergeSession(data[STORAGE_KEYS.session], message.partial || {}, now());
    await sessionSet({ [STORAGE_KEYS.session]: next });
    return { ok: true, session: next };
  }

  if (op === "clear-auth") {
    const data = await sessionGet(STORAGE_KEYS.session);
    const session = data[STORAGE_KEYS.session];
    if (session) {
      await sessionSet({
        [STORAGE_KEYS.session]: { ...session, authorization: null, replayHeaders: {} }
      });
    }
    return { ok: true };
  }

  if (op === "read-progress") {
    const data = await sessionGet([STORAGE_KEYS.progress, STORAGE_KEYS.collecting]);
    return {
      ok: true,
      progress: data[STORAGE_KEYS.progress] || null,
      collecting: data[STORAGE_KEYS.collecting] || null
    };
  }

  if (op === "set-new-reviews") {
    const detection = message.detection ?? null;
    await sessionSet({ [STORAGE_KEYS.newReviews]: detection });
    return { ok: true, newReviews: detection };
  }

  if (op === "read-new-reviews") {
    const data = await sessionGet(STORAGE_KEYS.newReviews);
    return { ok: true, newReviews: data[STORAGE_KEYS.newReviews] || null };
  }

  if (op === "read-cancel") {
    const data = await sessionGet(STORAGE_KEYS.cancelRequested);
    return { ok: true, cancelled: Boolean(data[STORAGE_KEYS.cancelRequested]) };
  }

  if (op === "patch-progress") {
    const data = await sessionGet([STORAGE_KEYS.progress, STORAGE_KEYS.cancelRequested]);
    const cancelled = Boolean(data[STORAGE_KEYS.cancelRequested]);
    const patch = message.patch || {};
    if (patch.phase !== "stopped" && patch.phase !== "error" && cancelled) {
      return { ok: true, written: false, cancelled: true };
    }
    const previous = data[STORAGE_KEYS.progress] || emptyProgress();
    const progress = { ...previous, ...patch };
    await sessionSet({ [STORAGE_KEYS.progress]: progress });
    return { ok: true, written: true, progress };
  }

  if (op === "append-debug") {
    const data = await sessionGet(STORAGE_KEYS.debugLog);
    const log = appendDebug(data[STORAGE_KEYS.debugLog], message.entry, CONFIG.debugLogCap);
    await sessionSet({ [STORAGE_KEYS.debugLog]: log });
    return { ok: true };
  }

  if (op === "set-export") {
    await sessionSet({ [STORAGE_KEYS.lastExport]: message.payload ?? null });
    return { ok: true };
  }

  if (op === "cache-delivery") {
    const values = {};
    if (message.payload) values[STORAGE_KEYS.lastExport] = message.payload;
    if (message.pending) {
      values[STORAGE_KEYS.pendingDelivery] = {
        sentCount: 0,
        ...message.pending
      };
    }
    await sessionSet(values);
    return { ok: true };
  }

  if (op === "clear-collecting") {
    await sessionSet({ [STORAGE_KEYS.collecting]: null });
    return { ok: true };
  }

  if (op === "report-error") {
    const text = message.text || errorMessage(message.code || "MODULE", message);
    const progress = {
      ...emptyProgress(),
      phase: "error",
      errors: 1,
      message: text,
      detail: message.detail || "",
      finishedAt: message.finishedAt || now()
    };
    const values = {
      [STORAGE_KEYS.progress]: progress,
      [STORAGE_KEYS.collecting]: null
    };
    if (message.clearAuth) {
      const data = await sessionGet(STORAGE_KEYS.session);
      const session = data[STORAGE_KEYS.session];
      if (session) {
        values[STORAGE_KEYS.session] = { ...session, authorization: null, replayHeaders: {} };
      }
    }
    await sessionSet(values);
    return { ok: true, progress };
  }

  return { ok: false, code: "UNKNOWN" };
}

/** Describe a collection failure without touching storage. */
export function describeFailure(err, translate = (code, error) => error?.message || code) {
  const code = err?.code || "MODULE";
  return {
    code,
    text: translate(code, err) || err?.message || code,
    status: err?.status ?? null,
    clearAuth: code === "TOKEN_EXPIRED"
  };
}

/**
 * Tell the worker about a failure. A broken send must not throw: that used to
 * hide the original error and leave the popup on "Conectando…".
 */
export async function reportFailure(err, { send, translate } = {}) {
  const described = describeFailure(err, translate);
  try {
    await send?.({
      type: "state",
      op: "report-error",
      code: described.code,
      text: described.text,
      status: described.status,
      clearAuth: described.clearAuth
    });
  } catch {
    /* Keep the original description. Do not surface this secondary failure. */
  }
  return described;
}
