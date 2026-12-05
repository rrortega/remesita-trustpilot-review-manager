import { CONFIG } from "./config.js";
import { classifyOrder } from "./dates.js";
import { normalizeReview } from "./normalize.js";

/**
 * True when `url` is the Trustpilot Business reviews page (`/reviews` or `/reviews/...`).
 */
export function isReviewsPageUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(String(url));
    if (parsed.origin !== CONFIG.trustpilot.appOrigin) return false;
    const basePath = CONFIG.trustpilot.reviewsPath;
    return parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`);
  } catch {
    return false;
  }
}

/**
 * Compact, safe metadata summary of a raw or normalized review.
 */
export function summarizeReview(review) {
  if (!review || typeof review !== "object") return null;
  const raw = review.raw && typeof review.raw === "object" ? review.raw : review;
  const consumer = raw.consumer && typeof raw.consumer === "object" ? raw.consumer : {};
  const idValue = review.id ?? raw.id ?? review.reviewId;
  const id = idValue == null || idValue === "" ? null : String(idValue).trim();
  if (!id) return null;

  const starsRaw = review.stars ?? raw.stars ?? raw.rating;
  const starsNum = starsRaw == null || starsRaw === "" ? null : Number(starsRaw);
  const stars = starsNum != null && Number.isFinite(starsNum) ? starsNum : null;

  const authorRaw = review.authorName ?? consumer.displayName ?? consumer.name ?? raw.authorName ?? review.author;
  const author = authorRaw != null && String(authorRaw).trim() ? String(authorRaw).trim() : null;

  const titleRaw = review.title ?? raw.title ?? review.text ?? raw.text;
  const title = titleRaw != null && String(titleRaw).trim() ? String(titleRaw).trim() : null;

  const createdAtRaw = review.createdAt ?? raw.createdAt ?? review.publishedAt;
  const createdAt = createdAtRaw != null && String(createdAtRaw).trim() ? String(createdAtRaw).trim() : null;

  return { id, createdAt, author, stars, title };
}

/**
 * Find the newest review by `createdAt` (falling back to the first review with an id).
 */
export function newestReviewSummary(reviews) {
  let best = null;
  let fallback = null;
  for (const review of reviews || []) {
    const summary = summarizeReview(review);
    if (!summary) continue;
    if (!fallback) fallback = summary;
    const time = Date.parse(summary.createdAt ?? "");
    if (Number.isNaN(time)) continue;
    if (!best || time >= best.time) best = { time, summary };
  }
  return best?.summary ?? fallback ?? null;
}

/**
 * Compare page 1 of Trustpilot results against the last stored sync state.
 * Returns `{ status: "initial" | "new" | "up_to_date", newCount, hasMore, latest, ... }`.
 */
export function detectNewReviews(
  pageResults,
  { lastSync = null, syncedIds = [], totalCount = null, pageLimit = CONFIG.trustpilot.pageLimit } = {}
) {
  const normalized = (pageResults || []).map((item) => normalizeReview(item)).filter(Boolean);
  const order = classifyOrder(normalized);
  const items = order === "asc" ? normalized.slice().reverse() : normalized;
  const syncedSet = new Set((syncedIds || []).map(String));
  const parsedTotal = totalCount != null && totalCount !== "" && Number.isFinite(Number(totalCount))
    ? Number(totalCount)
    : null;
  const checkedAt = new Date().toISOString();

  if (!lastSync?.newestReviewId && !lastSync?.newestCreatedAt && syncedSet.size === 0) {
    return {
      status: "initial",
      newCount: parsedTotal ?? items.length,
      hasMore: false,
      latest: items[0] ? summarizeReview(items[0]) : null,
      totalCount: parsedTotal,
      checkedAt
    };
  }

  const cursorId = lastSync?.newestReviewId ? String(lastSync.newestReviewId) : null;
  const cursorTime = lastSync?.newestCreatedAt ? Date.parse(lastSync.newestCreatedAt) : NaN;
  const newItems = [];
  let hitBoundary = false;

  for (const item of items) {
    if (cursorId && item.id === cursorId) {
      hitBoundary = true;
      break;
    }
    if (syncedSet.has(item.id)) {
      hitBoundary = true;
      continue;
    }
    if (!Number.isNaN(cursorTime)) {
      const itemTime = Date.parse(item.createdAt ?? "");
      if (!Number.isNaN(itemTime) && itemTime < cursorTime) {
        hitBoundary = true;
        break;
      }
    }
    newItems.push(item);
  }

  if (items.length < pageLimit || (parsedTotal != null && items.length >= parsedTotal)) {
    hitBoundary = true;
  }

  if (newItems.length > 0) {
    return {
      status: "new",
      newCount: newItems.length,
      hasMore: !hitBoundary,
      latest: summarizeReview(newItems[0]),
      items: newItems.slice(0, 5).map(summarizeReview),
      totalCount: parsedTotal,
      checkedAt
    };
  }

  return {
    status: "up_to_date",
    newCount: 0,
    hasMore: false,
    latest: items[0] ? summarizeReview(items[0]) : null,
    totalCount: parsedTotal,
    checkedAt
  };
}
