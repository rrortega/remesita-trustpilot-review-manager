import { CONFIG } from "./config.js";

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
 * Remesita ingest body. Empty fields are omitted. `enqueueAnalysis` is always set.
 *
 * Fixture fields used: id, stars, title, text, createdAt, referralEmail,
 * consumer.displayName, consumer.id, consumer.country (2 letters; countryCode
 * wins when the payload has it). Profile images are not in the search fixture;
 * known aliases are read when present.
 */
export function mapReviewToIngest(review, { enqueueAnalysis = true } = {}) {
  const { raw, consumer } = consumerOf(review);
  const id = text(review?.id ?? raw.id);
  const consumerId = text(consumer.id);
  const fields = {
    platform: "trustpilot",
    externalId: id,
    author: text(consumer.displayName || review?.authorName),
    authorEmail: text(raw.referralEmail || review?.referralEmail || consumer.email || consumer.emailAddress),
    authorPicture: picture(consumer),
    authorProfileUrl: consumerId ? CONFIG.userUrlTemplate.replace("{id}", encodeURIComponent(consumerId)) : null,
    rating: ratingOf(review, raw),
    title: text(review?.title ?? raw.title),
    comment: text(review?.text ?? raw.text),
    countryISO: countryISO(review, raw, consumer),
    createdAt: text(review?.createdAt ?? raw.createdAt),
    externalLink: id ? CONFIG.reviewUrlTemplate.replace("{id}", encodeURIComponent(id)) : null,
    enqueueAnalysis: Boolean(enqueueAnalysis)
  };
  const body = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === "enqueueAnalysis") {
      body[key] = value;
      continue;
    }
    if (value == null || value === "") continue;
    body[key] = value;
  }
  return body;
}
