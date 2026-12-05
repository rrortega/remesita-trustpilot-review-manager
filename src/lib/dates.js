import { CONFIG } from "./config.js";

/**
 * Offset of `timeZone` at `date`, in milliseconds.
 * Positive when the zone is ahead of UTC.
 */
export function timeZoneOffset(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hour,
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - date.getTime();
}

/** UTC instant of a civil date+time in `timeZone`. */
export function zonedTimeToUtc(dateStr, hours, minutes, seconds, millis, timeZone) {
  const [year, month, day] = String(dateStr).split("-").map(Number);
  if (!year || !month || !day) return null;
  let utc = Date.UTC(year, month - 1, day, hours, minutes, seconds, millis);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const offset = timeZoneOffset(new Date(utc), timeZone);
    const next = Date.UTC(year, month - 1, day, hours, minutes, seconds, millis) - offset;
    if (next === utc) break;
    utc = next;
  }
  const result = new Date(utc);
  return Number.isNaN(result.getTime()) ? null : result;
}

export function zonedStartUtc(dateStr, timeZone = CONFIG.dateTimeZone) {
  return zonedTimeToUtc(dateStr, 0, 0, 0, 0, timeZone);
}

/** Inclusive end: 1 ms before the next local midnight. */
export function zonedEndUtc(dateStr, timeZone = CONFIG.dateTimeZone) {
  const [year, month, day] = String(dateStr).split("-").map(Number);
  if (!year || !month || !day) return null;
  const next = new Date(Date.UTC(year, month - 1, day));
  next.setUTCDate(next.getUTCDate() + 1);
  const nextStr = next.toISOString().slice(0, 10);
  const startNext = zonedTimeToUtc(nextStr, 0, 0, 0, 0, timeZone);
  if (!startNext) return null;
  return new Date(startNext.getTime() - 1);
}

const SPANISH_MONTHS = {
  ene: 0,
  enero: 0,
  feb: 1,
  febrero: 1,
  mar: 2,
  marzo: 2,
  abr: 3,
  abril: 3,
  may: 4,
  mayo: 4,
  jun: 5,
  junio: 5,
  jul: 6,
  julio: 6,
  ago: 7,
  agosto: 7,
  sep: 8,
  sept: 8,
  septiembre: 8,
  oct: 9,
  octubre: 9,
  nov: 10,
  noviembre: 10,
  dic: 11,
  diciembre: 11
};

/**
 * Parse an ISO timestamp or a Spanish calendar date from the DOM.
 * Returns an ISO string, or null when the value is not a date.
 */
export function parseFlexibleDate(value, timeZone = CONFIG.dateTimeZone) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text) || /^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  const match = text
    .toLowerCase()
    .match(/(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})|(\d{1,2})\s+([a-záéíóú]+)\.?\s+(\d{4})/i);
  if (!match) return null;
  const day = Number(match[1] || match[4]);
  const monthName = (match[2] || match[5] || "").normalize("NFD").replace(/\p{M}/gu, "");
  const year = Number(match[3] || match[6]);
  const month = SPANISH_MONTHS[monthName];
  if (month == null || !day || !year) return null;
  const isoDay = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const instant = zonedStartUtc(isoDay, timeZone);
  return instant ? instant.toISOString() : null;
}

/**
 * Resolve the user's date controls.
 *
 * Explicit dates are sent to the API (and also applied client-side).
 * "Only new" moves the client cursor but does not change the API query:
 * the search endpoint's date semantics are unverified, and early-stop plus
 * the client filter still avoid posting reviews we already sent.
 */
export function resolveRange(settings, lastSync, timeZone = CONFIG.dateTimeZone) {
  const explicitFrom = settings?.dateFrom ? zonedStartUtc(settings.dateFrom, timeZone) : null;
  const explicitTo = settings?.dateTo ? zonedEndUtc(settings.dateTo, timeZone) : null;
  let clientFrom = explicitFrom;
  let clientTo = explicitTo;

  if (settings?.onlyNewSinceLastSync && lastSync?.status === "ok" && lastSync.newestCreatedAt) {
    const cursor = new Date(lastSync.newestCreatedAt);
    if (!Number.isNaN(cursor.getTime())) {
      clientFrom = clientFrom
        ? new Date(Math.max(clientFrom.getTime(), cursor.getTime()))
        : cursor;
    }
  }

  return {
    apiFrom: explicitFrom ? explicitFrom.toISOString() : null,
    apiTo: explicitTo ? explicitTo.toISOString() : null,
    clientFromMs: clientFrom ? clientFrom.getTime() : null,
    clientToMs: clientTo ? clientTo.getTime() : null
  };
}

export function reviewTime(review) {
  const parsed = Date.parse(review?.createdAt ?? "");
  return Number.isNaN(parsed) ? null : parsed;
}

/** "desc" when the first review is newer than the last, "asc" for the reverse. */
export function classifyOrder(results) {
  const times = (results || []).map((item) => reviewTime(item)).filter((value) => value != null);
  if (times.length < 2) return "unknown";
  const first = times[0];
  const last = times[times.length - 1];
  if (first === last) return "unknown";
  return first > last ? "desc" : "asc";
}

/**
 * True when this page is entirely past the window and further pages will be too,
 * given the detected order. The caller should stop without keeping the page.
 */
export function pagePastRange(results, { fromMs = null, toMs = null } = {}, order) {
  const times = (results || []).map((item) => reviewTime(item)).filter((value) => value != null);
  if (!times.length || (order !== "desc" && order !== "asc")) return false;
  const min = Math.min(...times);
  const max = Math.max(...times);
  if (order === "desc") {
    if (fromMs != null && max < fromMs) return true;
    if (fromMs == null && toMs != null && max < toMs) return true;
    return false;
  }
  if (toMs != null && min > toMs) return true;
  return false;
}

export function withinRange(createdAt, fromMs, toMs) {
  if (fromMs == null && toMs == null) return true;
  const time = Date.parse(createdAt ?? "");
  if (Number.isNaN(time)) return false;
  if (fromMs != null && time < fromMs) return false;
  if (toMs != null && time > toMs) return false;
  return true;
}
