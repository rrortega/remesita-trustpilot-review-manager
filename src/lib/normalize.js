import { CONFIG } from "./config.js";
import { parseFlexibleDate, withinRange } from "./dates.js";
import { dedupeById } from "./batch.js";

const AUTHOR_PLACEHOLDERS = new Set([
  "",
  "anon",
  "anonymous",
  "anonimo",
  "anónimo",
  "null",
  "undefined",
  "n/a",
  "na",
  "none",
  "unknown"
]);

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

function combinedName(object) {
  if (!object || typeof object !== "object") return null;
  const first = asString(object.firstName ?? object.first_name ?? object.givenName);
  const last = asString(object.lastName ?? object.last_name ?? object.familyName);
  if (first && last) return `${first} ${last}`;
  return first || last || null;
}

/**
 * Extract the best non-placeholder reviewer name across raw and normalized Trustpilot payloads.
 * Prefers concrete names over placeholders such as "Anon" or "Anonymous".
 */
export function extractAuthorName(source) {
  if (!source || typeof source !== "object") return null;
  const raw = source.raw && typeof source.raw === "object" ? source.raw : source;
  const topConsumer = source.consumer && typeof source.consumer === "object" ? source.consumer : {};
  const rawConsumer = raw.consumer && typeof raw.consumer === "object" ? raw.consumer : {};
  const authorObj = source.author && typeof source.author === "object" ? source.author : {};
  const rawAuthorObj = raw.author && typeof raw.author === "object" ? raw.author : {};
  const reviewerObj = source.reviewer && typeof source.reviewer === "object" ? source.reviewer : {};
  const userObj = source.user && typeof source.user === "object" ? source.user : {};

  const candidates = [
    source.authorName,
    typeof source.author === "string" ? source.author : null,
    topConsumer.displayName,
    topConsumer.name,
    topConsumer.display_name,
    topConsumer.fullName,
    combinedName(topConsumer),
    rawConsumer.displayName,
    rawConsumer.name,
    rawConsumer.display_name,
    rawConsumer.fullName,
    combinedName(rawConsumer),
    raw.authorName,
    raw.consumerName,
    raw.reviewerName,
    raw.displayName,
    source.consumerName,
    source.reviewerName,
    source.displayName,
    authorObj.displayName,
    authorObj.name,
    rawAuthorObj.displayName,
    rawAuthorObj.name,
    typeof raw.author === "string" ? raw.author : null,
    reviewerObj.displayName,
    reviewerObj.name,
    userObj.displayName,
    userObj.name,
    raw.referralName,
    source.referralName
  ];

  for (const candidate of candidates) {
    const value = asString(candidate);
    if (!value) continue;
    if (AUTHOR_PLACEHOLDERS.has(value.toLowerCase())) continue;
    return value;
  }
  return null;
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

function normalizeReply(raw) {
  if (!raw || typeof raw !== "object") return null;
  const firstArrayReply = Array.isArray(raw.replies) && raw.replies.length > 0 && typeof raw.replies[0] === "object"
    ? raw.replies[0]
    : null;
  const reply = [raw.companyReply, raw.businessReply, raw.reply, firstArrayReply]
    .find((candidate) => candidate && typeof candidate === "object") || null;

  const text = asString(reply?.text ?? reply?.message ?? reply?.body ?? raw.replyText ?? raw.reply_text);
  const rawDate = reply?.createdAt ?? reply?.date ?? raw.replyDate ?? raw.repliedAt ?? raw.reply_date;
  const date = asString(rawDate) || parseFlexibleDate(rawDate);
  const authorName = asString(reply?.authorBusinessUserName ?? reply?.authorName);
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
  const reply = normalizeReply(raw);
  const hasReply = Boolean(
    reply?.text
    || reply?.date
    || raw.hasReply === true
    || raw.isReplied === true
    || raw.replied === true
    || Number(raw.replyCount) > 0
    || (Array.isArray(raw.replies) && raw.replies.length > 0)
  );

  return {
    id,
    stars: asStars(raw.stars ?? raw.rating),
    title,
    titleTruncated: Boolean(title && (title.endsWith("…") || title.endsWith("..."))),
    text: asString(raw.text ?? raw.body ?? raw.content),
    language: asString(raw.language),
    authorName: extractAuthorName(raw),
    authorLocation: city || displayLocation,
    authorCountry: asString(consumer.country ?? consumer.countryCode),
    createdAt,
    publishedAt: createdAt,
    experienceDate: asString(raw.experiencedAt ?? raw.experienceDate) || parseFlexibleDate(raw.experiencedAt),
    verificationStatus: verification.verificationStatus,
    isInvited: verification.isInvited,
    hasReply,
    reply,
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
