import { CONFIG } from "./config.js";
import { parseFlexibleDate, withinRange } from "./dates.js";
import { dedupeById } from "./batch.js";

function asString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function asStars(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 5) return null;
  return number;
}

function cloneRaw(value) {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * AFSv2 is Trustpilot's invited Automatic Feedback Service.
 * Organic is the only source treated as not invited.
 * Any other non-empty source is treated as invited until the panel shows more values.
 */
export function mapVerification(source) {
  const name = asString(source);
  if (!name) return { verificationStatus: "unknown", isInvited: null };
  const normalized = name.toLowerCase();
  if (CONFIG.trustpilot.organicSources.includes(normalized)) {
    return { verificationStatus: "organic", isInvited: false };
  }
  return { verificationStatus: "invited", isInvited: true };
}

function normalizeReply(reply) {
  if (!reply || typeof reply !== "object") return null;
  const text = asString(reply.text ?? reply.message);
  const date = asString(reply.createdAt ?? reply.date) || parseFlexibleDate(reply.createdAt ?? reply.date);
  const authorName = asString(reply.authorBusinessUserName ?? reply.authorName);
  if (!text && !date && !authorName) return null;
  return { text, date, authorName };
}

export function reviewUrlFor(id) {
  if (!id) return null;
  return CONFIG.reviewUrlTemplate.replace("{id}", encodeURIComponent(id));
}

/**
 * Map one Trustpilot service-review object (search payload, or a close variant)
 * onto the outbound review shape. Returns null when there is no id.
 *
 * The search endpoint truncates `title` with an ellipsis. That string is kept
 * as-is and `titleTruncated` is set when it ends with "…" or "...".
 * There is no separate published or experience timestamp on this payload;
 * `publishedAt` mirrors `createdAt`, and `experienceDate` is set only when
 * `experiencedAt` is present. `referralEmail` stays inside `raw` only.
 */
export function normalizeReview(raw) {
  if (!raw || typeof raw !== "object") return null;
  const consumer = raw.consumer && typeof raw.consumer === "object" ? raw.consumer : {};
  const id = asString(raw.id ?? raw.reviewId);
  if (!id) return null;

  const source = asString(raw.source);
  const verification = mapVerification(source);
  const title = asString(raw.title);
  const createdAt = asString(raw.createdAt) || parseFlexibleDate(raw.createdAt);
  const city = asString(consumer.city);
  const displayLocation = asString(consumer.displayLocation);

  return {
    id,
    stars: asStars(raw.stars ?? raw.rating),
    title,
    titleTruncated: Boolean(title && (title.endsWith("…") || title.endsWith("..."))),
    text: asString(raw.text ?? raw.body ?? raw.content),
    language: asString(raw.language),
    authorName: asString(consumer.displayName ?? consumer.name ?? raw.authorName),
    authorLocation: city || displayLocation,
    authorCountry: asString(consumer.country ?? consumer.countryCode),
    createdAt,
    publishedAt: createdAt,
    experienceDate: asString(raw.experiencedAt ?? raw.experienceDate) || parseFlexibleDate(raw.experiencedAt),
    verificationStatus: verification.verificationStatus,
    isInvited: verification.isInvited,
    reply: normalizeReply(raw.companyReply ?? raw.reply),
    tags: Array.isArray(raw.tags) ? raw.tags.map((tag) => tag) : [],
    source,
    reviewUrl: reviewUrlFor(id),
    status: asString(raw.status),
    referenceId: asString(raw.referenceId),
    raw: cloneRaw(raw)
  };
}

/**
 * Normalize, apply the client date window, and drop duplicate ids.
 * Ids in `syncedIds` were already posted and are always left out.
 * The "only new" option narrows `clientFromMs`; it is not a second id list.
 */
export function prepareReviews(rawReviews, { clientFromMs = null, clientToMs = null, syncedIds = [] } = {}) {
  const skip = new Set((syncedIds || []).map(String));
  const normalized = [];
  for (const raw of rawReviews || []) {
    const review = normalizeReview(raw);
    if (!review) continue;
    if (!withinRange(review.createdAt, clientFromMs, clientToMs)) continue;
    if (skip.has(review.id)) continue;
    normalized.push(review);
  }
  return dedupeById(normalized);
}
