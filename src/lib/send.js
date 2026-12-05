import { classifyStatus, defaultShouldRetry, withRetry } from "./retry.js";
import { CONFIG } from "./config.js";
import { codedError } from "./errors.js";

/**
 * POST JSON. Resolves with `{ status }` for any HTTP response.
 * Network failures and timeouts throw `{ code: "NETWORK" }`.
 */
export async function postJson(url, body, { headers = {}, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const controller = typeof AbortController === "undefined" ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers
      },
      body: JSON.stringify(body),
      signal: controller?.signal
    });
    return { status: response.status, ok: response.ok };
  } catch (cause) {
    const aborted = cause?.name === "AbortError";
    throw codedError("NETWORK", aborted ? "Timeout" : cause?.message || "Network error");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * POST one batch, retrying 429, 5xx, and network errors.
 * Other 4xx throw `{ code: "FATAL" }` on the first attempt.
 */
export async function sendBatch(url, payload, options = {}) {
  const retry = { ...CONFIG.retryPost, ...(options.retry || {}) };
  return withRetry(
    async () => {
      const result = await postJson(url, payload, options);
      const kind = classifyStatus(result.status);
      if (kind === "OK") return result;
      if (kind === "FATAL") throw codedError("FATAL", `HTTP ${result.status}`, { status: result.status });
      if (kind === "RATE_LIMIT") throw codedError("RATE_LIMIT", "HTTP 429", { status: 429 });
      throw codedError("HTTP", `HTTP ${result.status}`, { status: result.status });
    },
    {
      ...retry,
      shouldRetry: (err) => defaultShouldRetry(err)
    }
  );
}
