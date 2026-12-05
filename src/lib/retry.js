/**
 * Retry an async operation with exponential backoff.
 * `shouldRetry` decides which errors are retryable. Fatal errors rethrow immediately.
 * Pass `sleep` and `random` from tests so they do not wait on a real clock.
 */
export async function withRetry(fn, options = {}) {
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const factor = options.factor ?? 2;
  const maxDelayMs = options.maxDelayMs ?? 15000;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  const onRetry = options.onRetry ?? (() => {});

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn({ attempt });
    } catch (err) {
      lastError = err;
      const retry = attempt < maxAttempts && Boolean(await shouldRetry(err, attempt));
      if (!retry) throw err;
      const exponential = Math.min(maxDelayMs, baseDelayMs * factor ** (attempt - 1));
      const jitter = Math.floor(random() * exponential * 0.25);
      const delay = exponential + jitter;
      await onRetry({ attempt, delay, error: err });
      await sleep(delay);
    }
  }
  throw lastError;
}

/** Network failures, 429, and HTTP 5xx. Other 4xx are fatal. */
export function defaultShouldRetry(err) {
  if (!err) return false;
  if (err.code === "NETWORK" || err.code === "RATE_LIMIT") return true;
  if (err.code === "HTTP" && Number(err.status) >= 500) return true;
  return false;
}

export function classifyStatus(status) {
  if (status === 429) return "RATE_LIMIT";
  if (status >= 500) return "HTTP";
  if (status >= 400) return "FATAL";
  if (status >= 200 && status < 300) return "OK";
  return "HTTP";
}
