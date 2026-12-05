const BLOCKED_HEADERS = new Set([
  "cookie",
  "host",
  "origin",
  "referer",
  "referrer",
  "content-length",
  "connection",
  "accept-encoding"
]);

/**
 * Merge a newly observed Trustpilot session over the previous one.
 * Empty incoming fields do not wipe a token we already stored.
 * Cookie and browser-managed headers are never kept.
 */
export function mergeSession(previous, partial, capturedAt = new Date().toISOString()) {
  const prior = previous && typeof previous === "object" ? previous : {};
  const incoming = partial && typeof partial === "object" ? partial : {};
  const replayHeaders = {};
  const combined = { ...(prior.replayHeaders || {}), ...(incoming.replayHeaders || {}) };
  for (const [key, value] of Object.entries(combined)) {
    if (!key || value == null || value === "") continue;
    const name = String(key).toLowerCase();
    if (BLOCKED_HEADERS.has(name)) continue;
    replayHeaders[name] = String(value);
  }
  const authorization = incoming.authorization || prior.authorization || replayHeaders.authorization || null;
  if (authorization) replayHeaders.authorization = String(authorization);
  return {
    authorization: authorization ? String(authorization) : null,
    businessUnitId: incoming.businessUnitId || prior.businessUnitId || null,
    replayHeaders,
    capturedAt,
    via: incoming.via || prior.via || null,
    sampleUrl: incoming.sampleUrl || prior.sampleUrl || null
  };
}

export function hasSession(session) {
  return Boolean(session?.authorization && session?.businessUnitId);
}

/** Safe hint for the options page. Never returns the token itself. */
export function tokenHint(authorization) {
  if (!authorization) return null;
  const value = String(authorization);
  return `…${value.slice(-4)}`;
}
