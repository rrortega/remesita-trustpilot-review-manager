/**
 * Runs in the page's main world on businessapp.b2b.trustpilot.com.
 * It must not import extension modules and must not throw into the host page.
 *
 * This file does not wrap window.fetch or XMLHttpRequest. A wrapper runs for
 * every page request, so Trustpilot's own blocked calls (doubleclick and other
 * hosts rejected by the page CSP) were reported as extension errors.
 * Token capture for api.trustpilot.com is done by the service
 * worker's webRequest listener. This bridge only replays the review search
 * when the content script asks, using the fetch function captured at
 * document_start, and only for that one URL.
 *
 * credentials stay "omit": the live panel does not use cookies.
 * Keep the path fragment `servicereviews/search` aligned with src/lib/config.js.
 */
(function installChambaProBridge() {
  try {
    if (window.__remesitaReviewBridge) return;
    window.__remesitaReviewBridge = true;

    const PAGE = "remesita-page";
    const EXT = "remesita-extension";
    const API_HOST = "api.trustpilot.com";
    const SEARCH_MARKER = "/servicereviews/search";
    const REPLY_PATH_RE = /^\/v1\/private\/reviews\/[a-f0-9]{24}\/reply$/i;
    const nativeFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;

    function post(payload) {
      window.postMessage({ source: PAGE, ...payload }, window.location.origin);
    }

    function allowedRequest(url, method) {
      try {
        const parsed = new URL(url, window.location.href);
        if (parsed.origin !== `https://${API_HOST}`) return false;
        if (method === "GET") return parsed.pathname.includes(SEARCH_MARKER);
        if (method === "POST") return REPLY_PATH_RE.test(parsed.pathname);
        return false;
      } catch {
        return false;
      }
    }

    function replayHeaders(incoming, method) {
      const headers = new Headers();
      const source = incoming && typeof incoming === "object" ? incoming : {};
      for (const [key, value] of Object.entries(source)) {
        if (value == null || value === "") continue;
        const name = String(key).toLowerCase();
        if (
          name === "authorization"
          || name === "apikey"
          || name === "accept"
          || name.startsWith("x-")
          || (method === "POST" && name === "content-type")
        ) {
          headers.set(name, String(value));
        }
      }
      if (!headers.has("accept")) headers.set("accept", "application/json");
      if (method === "POST" && !headers.has("content-type")) headers.set("content-type", "application/json");
      return headers;
    }

    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== EXT) return;
      if (data.type !== "fetch" || !nativeFetch) return;
      const method = String(data.method || "GET").toUpperCase();
      if (!allowedRequest(data.url, method)) {
        post({ type: "fetch-result", id: data.id, ok: false, error: "URL or method not allowed" });
        return;
      }

      const fetchInit = {
        method,
        credentials: "omit",
        headers: replayHeaders(data.headers, method)
      };
      if (method === "POST" && data.body !== undefined) {
        fetchInit.body = typeof data.body === "string" ? data.body : JSON.stringify(data.body);
      }

      nativeFetch(data.url, fetchInit)
        .then(async (response) => {
          const text = await response.text();
          let body = null;
          if (text) {
            try {
              body = JSON.parse(text);
            } catch {
              body = null;
            }
          }
          post({
            type: "fetch-result",
            id: data.id,
            ok: true,
            status: response.status,
            body
          });
        })
        .catch((error) => {
          post({
            type: "fetch-result",
            id: data.id,
            ok: false,
            error: error && error.message ? error.message : "Network error"
          });
        });
    });
  } catch {
    /* The business panel must keep working even if the bridge fails to install. */
  }
})();
