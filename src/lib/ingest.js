import { CONFIG } from "./config.js";
import { codedError } from "./errors.js";
import { mapReviewToIngest } from "./mapReview.js";

export function remesitaUrls(origin = CONFIG.remesita.apiOrigin) {
  const base = String(origin || CONFIG.remesita.apiOrigin).replace(/\/$/, "");
  return {
    origin: base,
    login: `${base}${CONFIG.remesita.loginPath}`,
    logout: `${base}${CONFIG.remesita.logoutPath}`,
    ingest: `${base}${CONFIG.remesita.ingestPath}`,
    respond: `${base}${CONFIG.remesita.respondPath}`
  };
}

/** Seconds or an HTTP date. Returns milliseconds, or null when the header is absent. */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Number(text) * 1000);
  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) return Math.max(0, parsed - now);
  return null;
}

function headerValue(response, name) {
  if (!response) return null;
  if (typeof response.headers?.get === "function") return response.headers.get(name);
  return response.retryAfter ?? response.headers?.[name] ?? null;
}

async function postJson(url, token, body, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });
    return {
      status: Number(response?.status ?? 0),
      retryAfterMs: retryAfterMs(headerValue(response, "retry-after"))
    };
  } catch (cause) {
    throw codedError("NETWORK", cause?.message || "Network error");
  }
}

function classifyIngest(result) {
  const { status } = result;
  if (status === 409) return { outcome: "duplicate", status };
  if (status >= 200 && status < 300) return { outcome: "sent", status };
  if (status === 401 || status === 403) throw codedError("AUTH", "Unauthorized", { status });
  if (status === 429) throw codedError("RATE_LIMIT", "Rate limited", { status, retryAfterMs: result.retryAfterMs });
  if (status >= 500) throw codedError("HTTP", `HTTP ${status}`, { status, retryAfterMs: result.retryAfterMs });
  throw codedError("FATAL", `HTTP ${status}`, { status });
}

export async function ingestOne({
  review,
  token,
  enqueueAnalysis = true,
  url,
  fetchImpl,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retry = CONFIG.remesita.retry,
  random = Math.random
}) {
  const body = mapReviewToIngest(review, { enqueueAnalysis });
  const maxAttempts = retry.maxAttempts ?? 5;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await postJson(url, token, body, fetchImpl);
      return { ...classifyIngest(result), externalId: body.externalId, body };
    } catch (error) {
      lastError = error;
      const retryable = error?.code === "NETWORK" || error?.code === "RATE_LIMIT" || error?.code === "HTTP";
      if (!retryable || attempt === maxAttempts) throw error;
      const exponential = Math.min(retry.maxDelayMs ?? 15000, (retry.baseDelayMs ?? 500) * (retry.factor ?? 2) ** (attempt - 1));
      const jitter = Math.floor(random() * exponential * 0.25);
      const wait = error.retryAfterMs != null ? error.retryAfterMs : exponential + jitter;
      await sleep(wait);
    }
  }
  throw lastError;
}

export function reviewExternalId(review) {
  const id = review?.id ?? review?.raw?.id;
  return id == null || id === "" ? null : String(id);
}

export function isFinishedStatus(status) {
  return status === "sent" || status === "duplicate";
}

export function tallyStatuses(reviews, statuses = {}) {
  const counts = { sent: 0, duplicates: 0, failed: 0, sending: 0, pending: 0 };
  for (const review of reviews || []) {
    const id = reviewExternalId(review);
    const status = id ? statuses[id] : null;
    if (status === "sent") counts.sent += 1;
    else if (status === "duplicate") counts.duplicates += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "sending") {
      counts.sending += 1;
      counts.pending += 1;
    } else counts.pending += 1;
  }
  return counts;
}

/**
 * POST each review that is not already sent or a known duplicate.
 * Concurrency defaults to 3. 401/403 stops the pool and leaves the rest pending.
 */
export async function ingestMany({
  reviews,
  statuses = {},
  token,
  enqueueAnalysis = true,
  concurrency = CONFIG.remesita.concurrency,
  url,
  fetchImpl,
  sleep,
  retry,
  random,
  shouldStop = () => false,
  onProgress = () => {}
}) {
  const next = { ...statuses };
  const queue = (reviews || []).filter((review) => !isFinishedStatus(next[reviewExternalId(review)]));
  for (const review of queue) {
    const id = reviewExternalId(review);
    if (id && !next[id]) next[id] = "pending";
  }
  let cursor = 0;
  let authError = null;
  let stopped = false;

  async function worker() {
    while (!authError && !stopped) {
      if (await shouldStop()) {
        stopped = true;
        return;
      }
      const index = cursor;
      cursor += 1;
      if (index >= queue.length) return;
      const review = queue[index];
      const id = reviewExternalId(review);
      if (id) {
        next[id] = "sending";
        await onProgress({ ...tallyStatuses(reviews, next), statuses: { ...next } });
      }
      try {
        const result = await ingestOne({
          review,
          token,
          enqueueAnalysis,
          url,
          fetchImpl,
          sleep,
          retry,
          random
        });
        if (id) next[id] = result.outcome;
      } catch (error) {
        if (error?.code === "AUTH") {
          if (id && next[id] === "sending") next[id] = "pending";
          authError = error;
          return;
        }
        if (id) next[id] = "failed";
      }
      await onProgress({ ...tallyStatuses(reviews, next), statuses: { ...next } });
    }
  }

  const workers = Math.max(1, Math.min(concurrency, queue.length || 1));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const counts = tallyStatuses(reviews, next);
  if (authError) {
    return { ok: false, code: "AUTH", status: authError.status ?? 401, statuses: next, ...counts };
  }
  if (stopped) {
    return { ok: false, code: "CANCELLED", statuses: next, ...counts };
  }
  return { ok: counts.failed === 0, code: counts.failed ? "PARTIAL" : "OK", statuses: next, ...counts };
}
