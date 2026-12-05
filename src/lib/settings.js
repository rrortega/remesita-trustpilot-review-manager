import { CONFIG } from "./config.js";

export const DEFAULT_SETTINGS = {
  pageLimit: CONFIG.trustpilot.pageLimit,
  dateFrom: "",
  dateTo: "",
  onlyNewSinceLastSync: false,
  debug: false,
  enqueueAnalysis: true
};

export const LIMITS = {
  pageLimit: { min: 1, max: CONFIG.trustpilot.maxPageLimit }
};

export const STORAGE_KEYS = {
  settings: "settings",
  auth: "remesitaAuth",
  authLog: "authLog",
  lastSync: "lastSync",
  syncedIds: "syncedIds",
  scannedReviews: "scannedReviews",
  session: "trustpilotSession",
  progress: "progress",
  lastExport: "lastExport",
  pendingDelivery: "pendingDelivery",
  newReviews: "newReviews",
  debugLog: "debugLog",
  cancelRequested: "cancelRequested",
  collecting: "collecting"
};

function clampInt(value, bounds, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  if (number < bounds.min || number > bounds.max) return fallback;
  return number;
}

export function mergeSettings(stored) {
  const source = stored && typeof stored === "object" ? stored : {};
  return {
    pageLimit: clampInt(source.pageLimit ?? DEFAULT_SETTINGS.pageLimit, LIMITS.pageLimit, DEFAULT_SETTINGS.pageLimit),
    dateFrom: String(source.dateFrom ?? ""),
    dateTo: String(source.dateTo ?? ""),
    onlyNewSinceLastSync: Boolean(source.onlyNewSinceLastSync),
    debug: Boolean(source.debug),
    enqueueAnalysis: source.enqueueAnalysis === undefined ? true : Boolean(source.enqueueAnalysis)
  };
}

/** @returns {string | null} a stable error code, or null when the settings are usable. */
export function validateSettings(settings) {
  if (!Number.isInteger(settings.pageLimit) || settings.pageLimit < LIMITS.pageLimit.min || settings.pageLimit > LIMITS.pageLimit.max) {
    return "PAGE_LIMIT";
  }
  if (settings.dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(settings.dateFrom)) return "DATE";
  if (settings.dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(settings.dateTo)) return "DATE";
  if (settings.dateFrom && settings.dateTo && settings.dateFrom > settings.dateTo) return "DATE_ORDER";
  return null;
}

export function authIsUsable(auth, now = Date.now()) {
  if (!auth?.token) return false;
  if (auth.expiresAt && Date.parse(auth.expiresAt) <= now) return false;
  return true;
}
