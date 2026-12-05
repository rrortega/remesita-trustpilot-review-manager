import { CONFIG } from "./config.js";
import { parseFlexibleDate } from "./dates.js";

const AUTHOR_PLACEHOLDERS = new Set(["", "anon", "anonymous", "anonimo", "anónimo", "null", "undefined", "n/a", "na", "none", "unknown"]);
const NON_AUTHOR_LINE_RE = /^(?:[0-5]\s*(?:de\s*5|stars?|estrellas?)|(?:\d+\s+(?:opiniones?|reviews?))|(?:responder|reply|editar|edit|compartir|share|ver\s+más|ver\s+mas|reportar|flag|invitada|organic|orgánica|verified|verificada))$/i;
const DATE_ONLY_RE = /^(?:\d{1,2}\s+(?:de\s+)?[a-záéíóú]+\.?(?:\s+de)?\s+\d{4}|\d{4}-\d{2}-\d{2}|hace\s+\d+|yesterday|today|hoy|ayer)$/i;
const POSITIVE_REPLY_MARKER_RE = /\b(?:editar respuesta|edit reply|eliminar respuesta|delete reply|tu respuesta|your reply|respuesta de la empresa|respuesta de|reply from|respondida|replied)\b/i;
const NEGATIVE_REPLY_MARKER_RE = /\b(?:sin respuesta|unreplied|no reply|not replied|awaiting reply)\b/i;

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

function cleanText(raw) {
  const value = raw == null ? "" : String(raw).replace(/\s+/g, " ").trim();
  return value || null;
}

function textOf(root, selector) {
  if (!root || !selector || typeof root.querySelector !== "function") return null;
  const node = root.querySelector(selector);
  return cleanText(node?.textContent);
}

function isUsableAuthorText(value, excludeTexts = []) {
  const text = cleanText(value);
  if (!text || text.length < 2 || text.length > 80) return false;
  if (AUTHOR_PLACEHOLDERS.has(text.toLowerCase())) return false;
  if (NON_AUTHOR_LINE_RE.test(text) || DATE_ONLY_RE.test(text)) return false;
  if (/^\d+$/.test(text)) return false;
  if (/^(?:estrella|star)/i.test(text) || /\b(?:stars?|estrellas?)\b/i.test(text)) return false;
  for (const excluded of excludeTexts) {
    if (excluded && text === excluded) return false;
  }
  return true;
}

/**
 * Extract the reviewer's name from a Trustpilot review DOM card.
 * Tries explicit selectors, user profile links, consumer header heuristics, and avatar alt text.
 */
export function extractAuthorFromCard(card, selectors = CONFIG.dom, excludeTexts = []) {
  if (!card || typeof card.querySelector !== "function") return null;

  if (selectors.author) {
    const nodes = typeof card.querySelectorAll === "function"
      ? Array.from(card.querySelectorAll(selectors.author))
      : [card.querySelector(selectors.author)].filter(Boolean);
    for (const node of nodes) {
      const candidate = cleanText(node?.textContent);
      if (isUsableAuthorText(candidate, excludeTexts)) return candidate;
    }
  }

  const userLink = card.querySelector("a[href*='/users/']");
  if (userLink) {
    const candidate = cleanText(userLink.textContent || userLink.getAttribute?.("aria-label"));
    if (isUsableAuthorText(candidate, excludeTexts)) return candidate;
  }

  if (typeof card.querySelectorAll === "function") {
    const headerNodes = card.querySelectorAll(
      "[class*='consumer' i] span, [class*='consumer' i] a, [class*='author' i], [class*='header' i] span, [class*='header' i] a"
    );
    for (const node of headerNodes) {
      if (node.closest?.("button, [role='button'], time")) continue;
      const candidate = cleanText(node.textContent);
      if (isUsableAuthorText(candidate, excludeTexts)) return candidate;
    }

    const avatars = card.querySelectorAll("img[alt]");
    for (const img of avatars) {
      const alt = cleanText(img.getAttribute?.("alt"));
      if (isUsableAuthorText(alt, excludeTexts)) return alt;
    }
  }

  return null;
}

/**
 * Detect whether a Trustpilot review DOM card already has a company reply.
 */
export function extractReplyFromCard(card, selectors = CONFIG.dom) {
  if (!card || typeof card.querySelector !== "function") {
    return { hasReply: false, replyText: null, replyDate: null };
  }

  const replyText = textOf(card, selectors.reply);
  const replyDateNode = selectors.replyDate ? card.querySelector(selectors.replyDate) : null;
  const replyDate = replyDateNode?.getAttribute?.("datetime") || cleanText(replyDateNode?.textContent) || null;
  const replyContainer = selectors.replyContainer ? card.querySelector(selectors.replyContainer) : null;

  let markerFound = Boolean(replyText || replyDate || replyContainer);
  if (!markerFound && typeof card.querySelectorAll === "function") {
    const actionNodes = card.querySelectorAll("button, a, [role='button'], [data-testid], [class*='reply' i]");
    for (const node of actionNodes) {
      const text = cleanText(node.textContent || node.getAttribute?.("aria-label") || "");
      if (!text) continue;
      if (NEGATIVE_REPLY_MARKER_RE.test(text)) continue;
      if (POSITIVE_REPLY_MARKER_RE.test(text)) {
        markerFound = true;
        break;
      }
    }
  }

  return {
    hasReply: markerFound,
    replyText,
    replyDate
  };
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
  const stars = starNode?.getAttribute?.("data-service-review-rating")
    || starNode?.getAttribute?.(selectors.starsAttribute)
    || starNode?.getAttribute?.("aria-label")
    || starNode?.getAttribute?.("alt")
    || card.getAttribute?.("data-service-review-rating")
    || card.getAttribute?.(selectors.starsAttribute)
    || starNode?.textContent
    || null;

  const dateNode = selectors.date ? card.querySelector?.(selectors.date) : null;
  const createdAt = dateNode?.getAttribute?.(selectors.dateAttribute || "datetime") || textOf(card, selectors.date);
  const title = textOf(card, selectors.title);
  const text = textOf(card, selectors.text);
  const authorName = extractAuthorFromCard(card, selectors, [title, text]);
  const reply = extractReplyFromCard(card, selectors);

  return {
    id,
    stars,
    title,
    text,
    authorName,
    createdAt,
    hasReply: reply.hasReply,
    replyText: reply.replyText,
    replyDate: reply.replyDate,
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
  const hasReply = Boolean(fields.hasReply || replyText || replyDate);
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
    hasReply,
    companyReply: replyText || replyDate ? { text: replyText, createdAt: replyDate } : null,
    _collectedVia: "dom",
    _syntheticId: !fields.id
  };
}
