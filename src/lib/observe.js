import { CONFIG } from "./config.js";

const KEEP_EXACT = new Set(["authorization", "apikey"]);

/**
 * Pull the bearer token and business unit id out of a request the SPA already made.
 * `headers` is the shape chrome.webRequest gives: [{ name, value }].
 * Returns null when the request is unrelated.
 */
export function extractSessionFromHeaders(url, headers) {
  if (!url || !String(url).includes(CONFIG.trustpilot.apiOrigin.replace("https://", ""))) return null;
  const map = {};
  for (const header of headers || []) {
    if (!header?.name) continue;
    map[String(header.name).toLowerCase()] = header.value;
  }
  const businessUnitId = businessUnitFromUrl(url);
  const authorization = map.authorization || null;
  if (!authorization && !businessUnitId) return null;

  const replayHeaders = {};
  for (const [name, value] of Object.entries(map)) {
    if (value == null || value === "") continue;
    if (KEEP_EXACT.has(name) || name.startsWith("x-")) replayHeaders[name] = value;
  }
  if (authorization) replayHeaders.authorization = authorization;

  let sampleUrl = String(url);
  try {
    const parsed = new URL(url);
    sampleUrl = `${parsed.origin}${parsed.pathname}`;
  } catch {
    /* keep the raw string */
  }

  return {
    authorization,
    businessUnitId,
    replayHeaders,
    sampleUrl,
    hasAuthorization: Boolean(authorization),
    isSearch: String(url).includes(CONFIG.trustpilot.searchMarker)
  };
}

export function businessUnitFromUrl(url) {
  const text = String(url);
  const search = text.match(/\/business-units\/([^/?#]+)\/servicereviews\/search/i);
  if (search) return decodeURIComponent(search[1]);
  const generic = text.match(/\/business-units\/([^/?#]+)\//i);
  if (!generic) return null;
  const id = decodeURIComponent(generic[1]);
  if (!id || id === "find" || id === "search") return null;
  return id;
}

export function appendDebug(log, entry, cap = CONFIG.debugLogCap) {
  const next = Array.isArray(log) ? log.slice() : [];
  next.push(entry);
  if (next.length > cap) return next.slice(next.length - cap);
  return next;
}

export function emptyProgress(overrides = {}) {
  return {
    phase: "idle",
    source: null,
    pages: 0,
    reviewsCollected: 0,
    batchesSent: 0,
    batchCount: 0,
    sent: 0,
    duplicates: 0,
    failed: 0,
    pending: 0,
    errors: 0,
    total: null,
    message: "",
    detail: "",
    startedAt: null,
    finishedAt: null,
    limitFellBack: false,
    datesFellBack: false,
    ...overrides
  };
}
