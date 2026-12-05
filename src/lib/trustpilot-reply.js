import { CONFIG } from "./config.js";

const TRUSTPILOT_REVIEW_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_REPLY_LENGTH = 5000;

/**
 * True when `id` is a valid 24-hex Trustpilot review ID (not a synthetic `dom-...` ID).
 */
export function isTrustpilotReviewId(id) {
  return TRUSTPILOT_REVIEW_ID_RE.test(String(id || "").trim());
}

/**
 * Build the Trustpilot Business reply endpoint URL for `reviewId`.
 */
export function buildReplyUrl(reviewId) {
  const path = CONFIG.trustpilot.replyPath.replace(
    "{reviewId}",
    encodeURIComponent(String(reviewId || "").trim())
  );
  return new URL(path, CONFIG.trustpilot.apiOrigin).toString();
}

/**
 * Publish a public business reply to a Trustpilot review via the page bridge `fetchImpl`.
 */
export async function publishTrustpilotReply({
  reviewId,
  message,
  authorization,
  replayHeaders = {},
  fetchImpl
}) {
  if (!isTrustpilotReviewId(reviewId)) {
    return {
      ok: false,
      code: "INVALID_ID",
      message: "Esta review no tiene un ID válido de Trustpilot. Recarga la página y vuelve a escanear."
    };
  }

  const cleanMessage = String(message ?? "").trim();
  if (!cleanMessage || cleanMessage.length > MAX_REPLY_LENGTH) {
    return {
      ok: false,
      code: "VALIDATION",
      message: cleanMessage
        ? `La respuesta supera el máximo permitido (${MAX_REPLY_LENGTH} caracteres).`
        : "Escribe una respuesta antes de publicar."
    };
  }

  if (!authorization || !String(authorization).trim()) {
    return {
      ok: false,
      code: "NO_SESSION",
      message: "No hay token de sesión de Trustpilot. Recarga el panel de reviews e inténtalo de nuevo."
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      code: "NETWORK",
      message: "No se pudo conectar con Trustpilot para publicar la respuesta."
    };
  }

  const url = buildReplyUrl(reviewId);
  const headers = {
    accept: "application/json",
    "content-type": "application/json",
    ...(replayHeaders || {}),
    authorization: String(authorization).trim()
  };

  let result;
  try {
    result = await fetchImpl(url, {
      method: "POST",
      headers,
      body: { message: cleanMessage }
    });
  } catch {
    return {
      ok: false,
      code: "NETWORK",
      message: "No se pudo conectar con Trustpilot para publicar la respuesta."
    };
  }

  const status = Number(result?.status ?? 0);
  if (status >= 200 && status < 300) {
    return {
      ok: true,
      status,
      repliedAt: result?.body?.createdAt || new Date().toISOString(),
      replyText: cleanMessage,
      body: result?.body ?? null
    };
  }

  if (status === 401) {
    return {
      ok: false,
      code: "TOKEN_EXPIRED",
      status: 401,
      message: "El token de Trustpilot expiró (401). Recarga el panel de reviews e inténtalo de nuevo."
    };
  }
  if (status === 403) {
    return {
      ok: false,
      code: "FORBIDDEN",
      status: 403,
      message: "Tu cuenta de Trustpilot no tiene permiso para responder esta review (403)."
    };
  }
  if (status === 429) {
    return {
      ok: false,
      code: "RATE_LIMIT",
      status: 429,
      message: "Trustpilot limitó las peticiones (429). Espera unos segundos e inténtalo de nuevo."
    };
  }

  const detail = String(result?.body?.message || result?.body?.error || "").trim();
  return {
    ok: false,
    code: "HTTP",
    status,
    message: detail
      ? `Trustpilot rechazó la respuesta (HTTP ${status}): ${detail}`
      : `Trustpilot respondió con error (HTTP ${status}).`
  };
}
