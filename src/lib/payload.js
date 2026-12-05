import { CONFIG } from "./config.js";

/** Body posted to the configured endpoint, one batch at a time. */
export function buildPayload({ businessUnit, collectedAt, reviews }) {
  return {
    source: CONFIG.payloadSource,
    businessUnit: businessUnit ?? null,
    collectedAt,
    reviews: reviews || []
  };
}

export function buildOutgoingHeaders(settings) {
  const headers = {};
  if (settings?.authHeaderName && settings?.authHeaderValue) {
    headers[settings.authHeaderName] = settings.authHeaderValue;
  }
  return headers;
}
