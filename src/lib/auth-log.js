const SECRET_KEYS = new Set(["password", "totp", "otp"]);
const TOKEN_KEYS = new Set([
  "token",
  "accesstoken",
  "access_token",
  "jwt",
  "idtoken",
  "id_token",
  "authorization",
  "x-auth-token",
  "x-access-token"
]);

export const AUTH_LOG_LIMIT = 20;
export const AUTH_LOG_BODY_LIMIT = 5 * 1024;

export function maskCredential(value) {
  const text = value == null ? "" : String(value);
  return `*** (${text.length})`;
}

export function maskTokenValue(value) {
  const text = String(value ?? "").replace(/^bearer\s+/i, "").trim();
  if (!text) return "***";
  if (text.length <= 4) return "***";
  return `${text.slice(0, 4)}...`;
}

function isSecretKey(key) {
  return SECRET_KEYS.has(String(key || "").toLowerCase());
}

function isTokenKey(key) {
  return TOKEN_KEYS.has(String(key || "").toLowerCase());
}

function maskNode(value, key = "", depth = 0) {
  if (depth > 8) return "[…]";
  if (Array.isArray(value)) return value.map((item) => maskNode(item, key, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) out[childKey] = maskNode(child, childKey, depth + 1);
    return out;
  }
  if (typeof value === "string" || typeof value === "number") {
    if (isSecretKey(key)) return maskCredential(value);
    if (isTokenKey(key)) return maskTokenValue(value);
    if (typeof value === "string" && (value.startsWith("rms_") || value.startsWith("eyJ"))) return maskTokenValue(value);
  }
  return value;
}

export function maskHeaders(headers) {
  if (!headers) return {};
  const map = {};
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      map[key] = value;
    });
  } else if (typeof headers === "object") {
    Object.assign(map, headers);
  }
  return maskNode(map);
}

export function maskBody(body) {
  if (typeof body === "string") {
    try {
      return maskNode(JSON.parse(body));
    } catch {
      return body;
    }
  }
  return maskNode(body);
}

export function formatResponseBody(text, limit = AUTH_LOG_BODY_LIMIT) {
  const raw = text == null ? "" : String(text);
  let pretty = raw;
  try {
    pretty = JSON.stringify(maskNode(JSON.parse(raw)), null, 2);
  } catch {
    pretty = String(maskNode(raw));
  }
  const truncated = pretty.length > limit;
  return {
    text: truncated ? `${pretty.slice(0, limit)}\n…[truncado]` : pretty,
    truncated,
    bytes: pretty.length
  };
}

export function describeFetchError(error) {
  const name = error?.name || "Error";
  const message = error?.message || String(error || "Error");
  const network = /failed to fetch|networkerror|network error|load failed/i.test(`${name} ${message}`);
  return {
    name,
    message,
    hint: network
      ? "Puede ser CORS, un permiso de host que falta (https://api.remesita.com/*) o la red. El login se hace desde el service worker."
      : ""
  };
}

export function buildAuthLogEntry({
  at = new Date().toISOString(),
  source = "service worker",
  method = "POST",
  url,
  requestHeaders,
  requestBody,
  response,
  error,
  elapsedMs,
  tokenField
}) {
  return {
    at,
    source,
    executedIn: "service worker",
    method,
    url,
    elapsedMs: elapsedMs ?? null,
    requestHeaders: maskHeaders(requestHeaders),
    requestBody: maskBody(requestBody),
    error: error ? describeFetchError(error) : null,
    status: response?.status ?? null,
    statusText: response?.statusText || "",
    responseHeaders: response ? maskHeaders(response.headers) : {},
    responseBody: response ? formatResponseBody(response.text) : null,
    tokenField: tokenField || null,
    tokenNote: tokenField ? `token en ${tokenField}` : "no se encontró token"
  };
}

export function appendAuthLog(existing, entry, limit = AUTH_LOG_LIMIT) {
  const next = Array.isArray(existing) ? existing.slice() : [];
  next.push(entry);
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export function formatAuthLog(entries) {
  if (!entries?.length) return "Todavía no hay intentos de autenticación.";
  return entries.map((entry) => {
    const lines = [
      `${entry.at} · ${entry.method} ${entry.url}`,
      `origen: ${entry.source} · ejecutado en: ${entry.executedIn} · ${entry.elapsedMs ?? "?"} ms`,
      `petición headers: ${JSON.stringify(entry.requestHeaders)}`,
      `petición body: ${JSON.stringify(entry.requestBody)}`
    ];
    if (entry.error) {
      lines.push(`excepción: ${entry.error.name}: ${entry.error.message}`);
      if (entry.error.hint) lines.push(entry.error.hint);
    } else {
      lines.push(`respuesta: HTTP ${entry.status} ${entry.statusText}`.trim());
      lines.push(`respuesta headers: ${JSON.stringify(entry.responseHeaders)}`);
      lines.push(`respuesta body: ${entry.responseBody?.text || ""}`);
    }
    lines.push(entry.tokenNote);
    return lines.join("\n");
  }).join("\n\n---\n\n");
}
