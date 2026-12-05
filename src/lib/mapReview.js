import { CONFIG } from "./config.js";
import { extractAuthorName } from "./normalize.js";

function text(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

function consumerOf(review) {
  const raw = review?.raw && typeof review.raw === "object" ? review.raw : review;
  const consumer = raw?.consumer && typeof raw.consumer === "object" ? raw.consumer : {};
  return { raw: raw || {}, consumer };
}

function countryISO(review, raw, consumer) {
  const location = raw.location && typeof raw.location === "object" ? raw.location : {};
  const candidates = [
    consumer.countryCode,
    consumer.country,
    location.countryCode,
    location.country,
    review?.authorCountry
  ];
  for (const candidate of candidates) {
    const value = text(candidate);
    if (value && /^[a-zA-Z]{2}$/.test(value)) return value.toUpperCase();
  }
  return null;
}

function ratingOf(review, raw) {
  const value = review?.stars ?? raw.stars;
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function picture(consumer) {
  return text(
    consumer.imageUrl
    || consumer.profileImageUrl
    || consumer.profileImage
    || consumer.picture
    || consumer.avatarUrl
    || consumer.image
  );
}

/**
 * Map a normalized Trustpilot review (or the raw search object) to one
 * Remesita ingest body. Empty fields are omitted. `enqueueAnalysis` and `hasReply` are always set.
 */
export function mapReviewToIngest(review, { enqueueAnalysis = true } = {}) {
  const { raw, consumer } = consumerOf(review);
  const id = text(review?.id ?? raw.id);
  const consumerId = text(consumer.id);
  const authorName = extractAuthorName(review) || extractAuthorName(raw);
  const replyObj = review?.reply && typeof review.reply === "object"
    ? review.reply
    : (raw.companyReply && typeof raw.companyReply === "object"
      ? raw.companyReply
      : (raw.businessReply && typeof raw.businessReply === "object" ? raw.businessReply : null));
  const replyText = text(review?.replyText ?? replyObj?.text ?? replyObj?.message ?? raw.replyText);
  const replyDate = text(review?.replyDate ?? replyObj?.date ?? replyObj?.createdAt ?? raw.replyDate);
  const hasReply = Boolean(
    review?.hasReply === true
    || raw.hasReply === true
    || raw.isReplied === true
    || raw.replied === true
    || replyText
    || replyDate
    || Number(raw.replyCount) > 0
    || (Array.isArray(raw.replies) && raw.replies.length > 0)
  );

  const fields = {
    platform: "trustpilot",
    externalId: id,
    author: authorName,
    authorName,
    authorEmail: text(raw.referralEmail || review?.referralEmail || consumer.email || consumer.emailAddress),
    authorPicture: picture(consumer),
    authorProfileUrl: consumerId ? CONFIG.userUrlTemplate.replace("{id}", encodeURIComponent(consumerId)) : null,
    rating: ratingOf(review, raw),
    title: text(review?.title ?? raw.title),
    comment: text(review?.text ?? raw.text),
    countryISO: countryISO(review, raw, consumer),
    createdAt: text(review?.createdAt ?? raw.createdAt),
    externalLink: id ? CONFIG.reviewUrlTemplate.replace("{id}", encodeURIComponent(id)) : null,
    hasReply,
    replyText,
    replyDate,
    enqueueAnalysis: Boolean(enqueueAnalysis)
  };
  const body = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === "enqueueAnalysis" || key === "hasReply") {
      body[key] = Boolean(value);
      continue;
    }
    if (value == null || value === "") continue;
    body[key] = value;
  }
  return body;
}
