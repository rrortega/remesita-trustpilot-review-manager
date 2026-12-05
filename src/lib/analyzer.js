import { extractAuthorName, normalizeReview } from "./normalize.js";

function toTimestamp(iso) {
  const time = Date.parse(iso ?? "");
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Strip heavy `raw` payload while retaining all fields needed by the Pro Analyzer & AI reply endpoint.
 */
export function compactReviewForCache(review) {
  const normalized = review?.reviewUrl && review?.authorName !== undefined && review?.hasReply !== undefined
    ? review
    : normalizeReview(review);
  if (!normalized?.id) return null;

  const authorName = extractAuthorName(normalized) || null;
  const reply = normalized.reply && (normalized.reply.text || normalized.reply.date || normalized.reply.authorName)
    ? {
        text: normalized.reply.text ?? null,
        date: normalized.reply.date ?? null,
        authorName: normalized.reply.authorName ?? null
      }
    : null;
  const hasReply = Boolean(normalized.hasReply || reply?.text || reply?.date);

  return {
    id: String(normalized.id),
    authorName,
    stars: normalized.stars ?? null,
    title: normalized.title ?? null,
    text: normalized.text ?? null,
    createdAt: normalized.createdAt ?? null,
    hasReply,
    reply,
    authorCountry: normalized.authorCountry ?? null,
    language: normalized.language ?? null,
    verificationStatus: normalized.verificationStatus ?? "unknown",
    isInvited: normalized.isInvited ?? null,
    reviewUrl: normalized.reviewUrl ?? null
  };
}

/**
 * Merge newly collected reviews into existing cached reviews by `id`, sorted newest-first.
 */
export function mergeScannedReviews(existing = [], incoming = [], cap = 2000) {
  const byId = new Map();
  for (const item of existing || []) {
    const compact = compactReviewForCache(item);
    if (compact) byId.set(compact.id, compact);
  }
  for (const item of incoming || []) {
    const compact = compactReviewForCache(item);
    if (compact) byId.set(compact.id, compact);
  }
  const merged = Array.from(byId.values());
  merged.sort((a, b) => toTimestamp(b.createdAt) - toTimestamp(a.createdAt));
  return merged.length > cap ? merged.slice(0, cap) : merged;
}

/**
 * Aggregate counts, reply rate, average rating, star distribution, and sentiment buckets.
 */
export function computeReviewStats(reviews = []) {
  const starsDistribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let total = 0;
  let replied = 0;
  let unreplied = 0;
  let criticalUnreplied = 0;
  let ratingSum = 0;
  let ratingCount = 0;
  let positive = 0;
  let neutral = 0;
  let negative = 0;

  for (const review of reviews || []) {
    if (!review) continue;
    total += 1;
    const isReplied = Boolean(review.hasReply || review.reply?.text || review.reply?.date);
    if (isReplied) replied += 1;
    else unreplied += 1;

    const stars = Number(review.stars);
    if (Number.isFinite(stars) && stars >= 1 && stars <= 5) {
      ratingSum += stars;
      ratingCount += 1;
      const bucket = Math.max(1, Math.min(5, Math.round(stars)));
      starsDistribution[bucket] += 1;
      if (stars >= 4) positive += 1;
      else if (stars === 3) neutral += 1;
      else negative += 1;
      if (!isReplied && stars <= 3) criticalUnreplied += 1;
    }
  }

  return {
    total,
    replied,
    unreplied,
    replyRate: total > 0 ? Math.round((replied / total) * 100) : 0,
    avgRating: ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(2)) : 0,
    starsDistribution,
    criticalUnreplied,
    positive,
    neutral,
    negative
  };
}

/**
 * Filter and sort cached reviews for the Pro Review Analyzer UI.
 */
export function filterAndSortReviews(
  reviews = [],
  { replyFilter = "all", starFilter = "all", query = "", sort = "newest" } = {}
) {
  const needle = String(query || "").trim().toLowerCase();
  const targetStar = starFilter && starFilter !== "all" ? Number(starFilter) : null;

  const filtered = (reviews || []).filter((review) => {
    if (!review) return false;
    const isReplied = Boolean(review.hasReply || review.reply?.text || review.reply?.date);
    const stars = Number(review.stars);

    if (replyFilter === "unreplied" && isReplied) return false;
    if (replyFilter === "replied" && !isReplied) return false;
    if (replyFilter === "critical_unreplied" && (isReplied || !Number.isFinite(stars) || stars > 3)) {
      return false;
    }

    if (targetStar != null && Number.isFinite(targetStar)) {
      if (!Number.isFinite(stars) || Math.round(stars) !== targetStar) return false;
    }

    if (needle) {
      const haystack = [
        review.authorName,
        review.title,
        review.text,
        review.reply?.text,
        review.id
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) return false;
    }

    return true;
  });

  filtered.sort((a, b) => {
    if (sort === "oldest") {
      return toTimestamp(a.createdAt) - toTimestamp(b.createdAt);
    }
    if (sort === "rating_asc") {
      return (Number(a.stars ?? 0) - Number(b.stars ?? 0)) || (toTimestamp(b.createdAt) - toTimestamp(a.createdAt));
    }
    if (sort === "rating_desc") {
      return (Number(b.stars ?? 0) - Number(a.stars ?? 0)) || (toTimestamp(b.createdAt) - toTimestamp(a.createdAt));
    }
    return toTimestamp(b.createdAt) - toTimestamp(a.createdAt);
  });

  return filtered;
}
