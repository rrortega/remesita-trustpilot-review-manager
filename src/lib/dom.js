import { CONFIG } from "./config.js";
import { parseFlexibleDate } from "./dates.js";

/** First number from 0 to 5 in a star label such as "3 de 5" or "3 stars". */
export function parseStars(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    return value >= 0 && value <= 5 ? value : null;
  }
  const match = String(value).match(/[0-5](?:[.,]\d)?/);
  if (!match) return null;
  const number = Number(match[0].replace(",", "."));
  if (!Number.isFinite(number) || number < 0 || number > 5) return null;
  return number;
}

export function stableDomId(fields) {
  const source = [fields?.authorName, fields?.createdAt, fields?.title, fields?.text]
    .map((part) => part ?? "")
    .join("|");
  let hash = 5381;
  for (let index = 0; index < source.length; index += 1) {
    hash = ((hash << 5) + hash) ^ source.charCodeAt(index);
  }
  return `dom-${(hash >>> 0).toString(16)}`;
}

function textOf(root, selector) {
  if (!root || !selector || typeof root.querySelector !== "function") return null;
  const node = root.querySelector(selector);
  const value = node?.textContent?.replace(/\s+/g, " ").trim();
  return value || null;
}

/**
 * Read one `div.review` card. Selectors come from CONFIG.dom.
 * `id` is null when the card does not expose a Trustpilot id; the caller
 * may still build a synthetic id via `domFieldsToRaw`.
 */
export function readCard(card, selectors = CONFIG.dom) {
  if (!card) return null;
  const attributeId = selectors.idAttribute ? card.getAttribute?.(selectors.idAttribute) : null;
  const href = card.querySelector?.(selectors.link)?.getAttribute?.("href") || "";
  const fromHref = String(href).match(/\/reviews\/([a-f0-9]{24})/i)?.[1] || null;
  let id = attributeId || fromHref || null;
  if (id && !/^[a-f0-9]{24}$/i.test(id)) {
    id = String(id).match(/[a-f0-9]{24}/i)?.[0] || null;
  }

  const starNode = selectors.stars ? card.querySelector?.(selectors.stars) : null;
  const stars = starNode?.getAttribute?.(selectors.starsAttribute)
    || starNode?.getAttribute?.("aria-label")
    || starNode?.getAttribute?.("alt")
    || card.getAttribute?.(selectors.starsAttribute)
    || starNode?.textContent
    || null;

  const dateNode = selectors.date ? card.querySelector?.(selectors.date) : null;
  const createdAt = dateNode?.getAttribute?.(selectors.dateAttribute || "datetime") || textOf(card, selectors.date);

  return {
    id,
    stars,
    title: textOf(card, selectors.title),
    text: textOf(card, selectors.text),
    authorName: textOf(card, selectors.author),
    createdAt,
    replyText: textOf(card, selectors.reply),
    replyDate: selectors.replyDate
      ? (card.querySelector?.(selectors.replyDate)?.getAttribute?.("datetime") || textOf(card, selectors.replyDate))
      : null,
    source: textOf(card, selectors.source),
    language: textOf(card, selectors.language),
    country: textOf(card, selectors.country),
    city: textOf(card, selectors.city)
  };
}

/** Turn DOM fields into the raw object `normalizeReview` already understands. */
export function domFieldsToRaw(fields) {
  if (!fields) return null;
  const id = fields.id || stableDomId(fields);
  if (!id) return null;
  const replyText = fields.replyText || null;
  const replyDate = parseFlexibleDate(fields.replyDate);
  return {
    id,
    stars: parseStars(fields.stars),
    title: fields.title ?? null,
    text: fields.text ?? null,
    language: fields.language ?? null,
    source: fields.source ?? null,
    status: null,
    createdAt: parseFlexibleDate(fields.createdAt),
    experiencedAt: null,
    referenceId: null,
    tags: [],
    consumer: {
      displayName: fields.authorName ?? null,
      city: fields.city ?? null,
      country: fields.country ?? null
    },
    companyReply: replyText || replyDate ? { text: replyText, createdAt: replyDate } : null,
    _collectedVia: "dom",
    _syntheticId: !fields.id
  };
}
