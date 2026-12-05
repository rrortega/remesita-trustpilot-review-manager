import { CONFIG } from "./config.js";
import { classifyOrder, pagePastRange } from "./dates.js";
import { codedError } from "./errors.js";
import { defaultShouldRetry, withRetry } from "./retry.js";

/**
 * Build the service-review search URL the business panel calls.
 * Empty dates become the literal string "undefined", matching the SPA.
 */
export function buildSearchUrl({ businessUnitId, fromDate = null, toDate = null, limit, offset }) {
  const path = CONFIG.trustpilot.searchPath.replace(
    "{businessUnitId}",
    encodeURIComponent(businessUnitId)
  );
  const url = new URL(path, CONFIG.trustpilot.apiOrigin);
  url.searchParams.set("fromDate", fromDate ?? CONFIG.trustpilot.query.fromDate);
  url.searchParams.set("toDate", toDate ?? CONFIG.trustpilot.query.toDate);
  url.searchParams.set("contacted", CONFIG.trustpilot.query.contacted);
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("offset", String(offset));
  return url.toString();
}

function clampLimit(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return CONFIG.trustpilot.pageLimit;
  return Math.min(number, CONFIG.trustpilot.maxPageLimit);
}

/**
 * `fetchImpl(url, { headers })` resolves `{ status, body }`.
 * `body` is already parsed JSON (or null). Throws `{ code: "NETWORK" }` on transport failure.
 */
async function requestPage(fetchImpl, url, headers) {
  let result;
  try {
    result = await fetchImpl(url, { headers });
  } catch (cause) {
    throw codedError("NETWORK", cause?.message || "Network error");
  }
  const status = Number(result?.status ?? 0);
  if (status === 401) throw codedError("TOKEN_EXPIRED", "Unauthorized", { status });
  if (status === 403) throw codedError("FORBIDDEN", "Forbidden", { status });
  if (status === 429) throw codedError("RATE_LIMIT", "Rate limited", { status });
  if (status < 200 || status >= 300) throw codedError("HTTP", `HTTP ${status}`, { status });

  const body = result?.body;
  const resultsKey = CONFIG.trustpilot.response.results;
  const countKey = CONFIG.trustpilot.response.count;
  if (!body || typeof body !== "object" || !Array.isArray(body[resultsKey])) {
    throw codedError("SHAPE", "Unexpected review list shape", { status });
  }
  const count = Number(body[countKey]);
  return {
    results: body[resultsKey],
    count: Number.isFinite(count) ? count : null
  };
}

function canLadder(err) {
  return err?.code === "HTTP" && err.status !== 401 && err.status !== 403;
}

/**
 * Page through servicereviews/search until `count` is reached.
 *
 * When `pageLimit` is above the fallback (20) and the first page errors,
 * the same request is retried with limit 20. When explicit API dates error,
 * they are dropped and the caller still filters client-side.
 * 401 and 403 are never retried and never downgraded.
 */
export async function collectViaApi(options) {
  const businessUnitId = options.businessUnitId;
  const authorization = options.authorization;
  if (!businessUnitId || !authorization) {
    throw codedError("NO_SESSION", "Missing Trustpilot session");
  }

  const fallbackLimit = options.fallbackLimit ?? CONFIG.trustpilot.query.limit;
  const fetchImpl = options.fetchImpl;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pageDelayMs = options.pageDelayMs ?? CONFIG.trustpilot.pageDelayMs;
  const maxPages = options.maxPages ?? CONFIG.trustpilot.maxPages;
  const onProgress = options.onProgress ?? (() => {});
  const shouldStop = options.shouldStop ?? (() => false);
  const retry = { ...CONFIG.retryGet, ...(options.retry || {}) };
  const clientFromMs = options.clientFromMs ?? null;
  const clientToMs = options.clientToMs ?? null;
  const stopAtReviewId = options.stopAtReviewId ? String(options.stopAtReviewId) : null;

  const headers = {
    accept: "application/json",
    ...(options.replayHeaders || {}),
    authorization
  };

  let limit = clampLimit(options.pageLimit ?? CONFIG.trustpilot.pageLimit);
  let limitFellBack = false;
  let useApiDates = Boolean(options.fromDate || options.toDate);
  let datesFellBack = false;
  let offset = 0;
  let pages = 0;
  let total = null;
  let order = "unknown";
  let stoppedEarly = false;
  let duplicatePage = false;
  const reviews = [];
  const seen = new Set();

  const fetchWithRetry = (url) => withRetry(() => requestPage(fetchImpl, url, headers), {
    ...retry,
    sleep,
    shouldRetry: (err) => defaultShouldRetry(err)
  });

  while (pages < maxPages) {
    if (await shouldStop()) throw codedError("CANCELLED", "Cancelled");

    const url = buildSearchUrl({
      businessUnitId,
      fromDate: useApiDates ? options.fromDate : null,
      toDate: useApiDates ? options.toDate : null,
      limit,
      offset
    });

    let page;
    try {
      page = await fetchWithRetry(url);
    } catch (err) {
      if (err.code === "TOKEN_EXPIRED" || err.code === "FORBIDDEN" || err.code === "CANCELLED") throw err;
      if (reviews.length === 0 && !limitFellBack && limit !== fallbackLimit && canLadder(err)) {
        limit = fallbackLimit;
        limitFellBack = true;
        await onProgress(snapshot("limit-fallback"));
        continue;
      }
      if (reviews.length === 0 && useApiDates && canLadder(err)) {
        useApiDates = false;
        datesFellBack = true;
        await onProgress(snapshot("dates-fallback"));
        continue;
      }
      throw err;
    }

    const results = page.results;
    if (results.length === 0) break;

    const allSeen = results.every((item) => item?.id != null && seen.has(String(item.id)));
    if (allSeen) {
      stoppedEarly = true;
      duplicatePage = total == null || reviews.length < total;
      break;
    }

    if (order === "unknown") order = classifyOrder(results);
    if (stopAtReviewId && order !== "asc") {
      const hitIndex = results.findIndex((item) => item?.id != null && String(item.id) === stopAtReviewId);
      if (hitIndex !== -1) {
        const slice = results.slice(0, hitIndex);
        for (const item of slice) {
          if (item?.id != null) seen.add(String(item.id));
          reviews.push(item);
        }
        pages += 1;
        if (total == null && page.count != null) total = page.count;
        offset += slice.length;
        stoppedEarly = true;
        await onProgress(snapshot("stop-review-id"));
        break;
      }
    }
    if (pagePastRange(results, { fromMs: clientFromMs, toMs: clientToMs }, order)) {
      stoppedEarly = true;
      break;
    }

    for (const item of results) {
      if (item?.id != null) seen.add(String(item.id));
      reviews.push(item);
    }

    pages += 1;
    if (total == null && page.count != null) total = page.count;
    offset += results.length;
    await onProgress(snapshot("page"));

    if (total != null && offset >= total) break;
    if (page.count == null && results.length < limit) break;
    await sleep(pageDelayMs);
  }

  return {
    reviews,
    pages,
    total,
    offset,
    limitUsed: limit,
    limitFellBack,
    datesFellBack,
    stoppedEarly,
    duplicatePage,
    order
  };

  function snapshot(reason) {
    return {
      reason,
      pages,
      offset,
      total,
      limit,
      limitFellBack,
      datesFellBack,
      collected: reviews.length,
      order
    };
  }
}
