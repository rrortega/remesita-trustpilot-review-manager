/**
 * Isolated-world bridge for the Trustpilot Business reviews page.
 * Pagination runs here so it survives service-worker restarts.
 * Each page is fetched in the MAIN world (correct Origin). Batches are posted
 * by the service worker.
 */
(() => {
  if (globalThis.__remesitaContent) return;
  globalThis.__remesitaContent = true;

  const PAGE = "remesita-page";
  const EXT = "remesita-extension";
  const CHECK_POLL_MS = 5 * 60 * 1000;
  const pending = new Map();
  let libPromise = null;
  let nunitoLoadPromise = null;
  let lastUrl = window.location.href;
  let checkInFlight = false;
  let checkTimer = null;
  let pollTimer = null;
  let activeDetection = null;
  let bannerDismissedKey = null;
  let bannerInitiated = false;
  let bannerState = "hidden"; // "hidden" | "prompt" | "running" | "result"
  let bannerHost = null;
  let bannerRefs = null;
  let analyzerController = null;

  function loadLib() {
    if (!libPromise) libPromise = import(chrome.runtime.getURL("src/lib/index.js"));
    return libPromise;
  }

  function pageFetch(url, { method = "GET", headers, body } = {}) {
    const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error("Timeout");
        error.code = "NETWORK";
        reject(error);
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      window.postMessage({ source: EXT, type: "fetch", id, url, method, headers, body }, window.location.origin);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== PAGE) return;
    if (data.type === "fetch-result") {
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      clearTimeout(waiter.timer);
      if (data.ok) waiter.resolve({ status: data.status, body: data.body });
      else {
        const error = new Error(data.error || "Network error");
        error.code = "NETWORK";
        waiter.reject(error);
      }
      return;
    }
    if (data.type === "capture") void rememberCapture(data);
    if (data.type === "net-log") void rememberLog(data);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "start-collect") return undefined;
    sendResponse({ accepted: true });
    void runCollect({
      send: message.send !== false,
      onlyNew: Boolean(message.onlyNew)
    }).catch((error) => {
      void fail(error);
    });
    return undefined;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings) {
      window.postMessage(
        { source: EXT, type: "set-debug", debug: Boolean(changes.settings.newValue?.debug) },
        window.location.origin
      );
    }
    if (area === "local" && changes.remesitaAuth) {
      bannerDismissedKey = null;
      activeDetection = null;
      void handleAuthOrRouteChange();
    }
    if (area === "local" && changes.lastSync) {
      bannerDismissedKey = null;
      if (bannerState !== "result") {
        scheduleCheck(400);
      }
    }
    if (area === "local" && changes.scannedReviews) {
      const nextList = Array.isArray(changes.scannedReviews.newValue) ? changes.scannedReviews.newValue : [];
      if (analyzerController) {
        analyzerController.setReviews(nextList);
      }
    }
    if (area === "local" && changes.syncedIds) {
      const nextIds = Array.isArray(changes.syncedIds.newValue) ? changes.syncedIds.newValue : [];
      analyzerController?.setSyncedIds(nextIds);
    }
    if (area === "session" && changes.trustpilotSession) {
      const next = changes.trustpilotSession.newValue;
      if (next?.authorization && next?.businessUnitId && !activeDetection && !checkInFlight) {
        scheduleCheck(300);
      }
    }
    if (area === "session" && changes.progress) {
      const nextProgress = changes.progress.newValue || null;
      analyzerController?.setProgress(nextProgress);
      syncBannerFromProgress(nextProgress);
    }
  });

  void announce();
  installProactiveWatcher();

  async function announce() {
    try {
      const lib = await loadLib();
      const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.settings);
      const settings = lib.mergeSettings(stored[lib.STORAGE_KEYS.settings]);
      window.postMessage({ source: EXT, type: "set-debug", debug: settings.debug }, window.location.origin);
    } catch {
      /* collection will surface a module error if this keeps failing */
    }
    window.postMessage({ source: EXT, type: "hello" }, window.location.origin);
  }

  async function debugEnabled(lib) {
    const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.settings);
    return lib.mergeSettings(stored[lib.STORAGE_KEYS.settings]).debug;
  }

  async function callState(op, extra = {}) {
    return chrome.runtime.sendMessage({ type: "state", op, ...extra });
  }

  async function rememberCapture(data) {
    try {
      const lib = await loadLib();
      const extracted = lib.extractSessionFromHeaders(data.url, data.headers);
      if (!extracted) return;
      await callState("merge-session", { partial: { ...extracted, via: "page" } });
      await rememberLog({
        via: "page",
        url: extracted.sampleUrl,
        hasAuthorization: extracted.hasAuthorization,
        businessUnitId: extracted.businessUnitId,
        kind: "capture"
      });
    } catch {
      /* ignore observation failures */
    }
  }

  async function rememberLog(entry) {
    try {
      const lib = await loadLib();
      if (!(await debugEnabled(lib))) return;
      await callState("append-debug", {
        entry: {
          at: new Date().toISOString(),
          via: entry.via || "page",
          url: entry.url || null,
          method: entry.method || null,
          status: entry.status ?? null,
          hasAuthorization: Boolean(entry.hasAuthorization),
          businessUnitId: entry.businessUnitId || null,
          topKeys: entry.topKeys || null,
          count: entry.count ?? null,
          results: entry.results ?? null,
          kind: entry.kind || "response"
        }
      });
    } catch {
      /* ignore */
    }
  }

  async function cancelled() {
    const response = await callState("read-cancel");
    return Boolean(response?.cancelled);
  }

  async function setProgress(patch) {
    const response = await callState("patch-progress", { patch });
    return Boolean(response?.written);
  }

  async function readSession() {
    const response = await callState("read-session");
    return response?.session || null;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function scrollReviews(selectors) {
    const card = document.querySelector(selectors.card);
    const configured = selectors.scrollContainer ? document.querySelector(selectors.scrollContainer) : null;
    const scroller = configured || findScrollParent(card);
    if (!scroller || scroller === document.body || scroller === document.documentElement || scroller === document.scrollingElement) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return;
    }
    scroller.scrollTop = scroller.scrollHeight;
  }

  function findScrollParent(node) {
    let element = node?.parentElement || null;
    while (element) {
      const style = getComputedStyle(element);
      const scrollable = /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 40;
      if (scrollable) return element;
      element = element.parentElement;
    }
    return null;
  }

  async function collectDom(lib, shouldStop, onRound) {
    const selectors = lib.CONFIG.dom;
    const seen = new Map();
    let stable = 0;
    let round = 0;
    while (round < selectors.maxRounds && stable < selectors.stableRoundsToStop) {
      if (await shouldStop()) throw Object.assign(new Error("Cancelled"), { code: "CANCELLED" });
      const before = seen.size;
      document.querySelectorAll(selectors.card).forEach((card) => {
        const raw = lib.domFieldsToRaw(lib.readCard(card, selectors));
        if (raw?.id && !seen.has(raw.id)) seen.set(raw.id, raw);
      });
      round += 1;
      if (seen.size === before) stable += 1;
      else stable = 0;
      await onRound({ round, collected: seen.size, stable });
      if (stable >= selectors.stableRoundsToStop) break;
      scrollReviews(selectors);
      await sleep(selectors.scrollPauseMs);
    }
    return [...seen.values()];
  }

  async function finish(patch) {
    try {
      await callState("clear-collecting");
    } catch {
      /* The progress write below is what the popup reads. */
    }
    await setProgress({ ...patch, finishedAt: new Date().toISOString() });
  }

  async function fail(err) {
    try {
      let translate = (code, error) => error?.message || String(code);
      try {
        const lib = await loadLib();
        translate = (code, error) => lib.errorMessage(code, error);
        await lib.reportFailure(err, {
          translate,
          send: (payload) => chrome.runtime.sendMessage(payload)
        });
        return;
      } catch {
        /* reportFailure already swallows send failures; this is a load failure. */
      }
      const code = err?.code || "MODULE";
      await chrome.runtime.sendMessage({
        type: "state",
        op: "report-error",
        code,
        text: translate(code, err),
        clearAuth: code === "TOKEN_EXPIRED"
      });
    } catch {
      /* Never throw from fail(). The popup stays on the last progress text if both reports fail. */
    }
  }

  async function runCollect({ send = true, onlyNew = false } = {}) {
    let lib;
    try {
      lib = await loadLib();
    } catch (error) {
      await fail({ code: "MODULE", message: error?.message });
      return;
    }

    try {
      if (await cancelled()) {
        await finish({ phase: "stopped", message: lib.errorMessage("CANCELLED") });
        return;
      }

      const stored = await chrome.storage.local.get([
        lib.STORAGE_KEYS.settings,
        lib.STORAGE_KEYS.lastSync,
        lib.STORAGE_KEYS.syncedIds,
        lib.STORAGE_KEYS.scannedReviews
      ]);
      const settings = lib.mergeSettings(stored[lib.STORAGE_KEYS.settings]);
      const existingScanned = Array.isArray(stored[lib.STORAGE_KEYS.scannedReviews])
        ? stored[lib.STORAGE_KEYS.scannedReviews]
        : [];
      const effectiveSettings = {
        ...settings,
        onlyNewSinceLastSync: settings.onlyNewSinceLastSync || onlyNew
      };
      const lastSync = stored[lib.STORAGE_KEYS.lastSync] || null;
      const syncedIds = stored[lib.STORAGE_KEYS.syncedIds] || [];
      const range = lib.resolveRange(effectiveSettings, lastSync);
      const stopAtReviewId = effectiveSettings.onlyNewSinceLastSync && lastSync?.status === "ok"
        ? (lastSync.newestReviewId || null)
        : null;
      const startedAt = new Date().toISOString();

      await setProgress(lib.emptyProgress({
        phase: "collecting",
        startedAt,
        message: "Buscando el token de la sesión…"
      }));

      let session = await readSession();
      if (!lib.hasSession(session)) {
        window.postMessage({ source: EXT, type: "hello" }, window.location.origin);
        await sleep(200);
        session = await readSession();
      }

      const fallbackCodes = new Set(["NO_SESSION", "SHAPE", "NETWORK", "HTTP"]);
      let source = "api";
      let rawReviews = [];
      let flags = { limitFellBack: false, datesFellBack: false, pages: 0, total: null };
      let businessUnitId = session?.businessUnitId || null;

      try {
        if (!lib.hasSession(session)) throw lib.codedError("NO_SESSION", "Missing session");
        const collected = await lib.collectViaApi({
          businessUnitId: session.businessUnitId,
          authorization: session.authorization,
          replayHeaders: session.replayHeaders,
          pageLimit: effectiveSettings.pageLimit,
          fromDate: range.apiFrom,
          toDate: range.apiTo,
          clientFromMs: range.clientFromMs,
          clientToMs: range.clientToMs,
          stopAtReviewId,
          fetchImpl: pageFetch,
          shouldStop: () => cancelled(),
          onProgress: async (snapshot) => {
            const total = snapshot.total;
            const message = total
              ? `Página ${snapshot.pages} · ${snapshot.collected} de ${total}`
              : `Página ${snapshot.pages} · ${snapshot.collected} reviews`;
            await setProgress({
              phase: "collecting",
              source: "api",
              pages: snapshot.pages,
              reviewsCollected: snapshot.collected,
              total,
              limitFellBack: snapshot.limitFellBack,
              datesFellBack: snapshot.datesFellBack,
              message,
              detail: lib.sourceDetail("api", snapshot)
            });
          }
        });
        rawReviews = collected.reviews;
        flags = collected;
        businessUnitId = session.businessUnitId;
      } catch (error) {
        if (!fallbackCodes.has(error.code)) throw error;
        source = "dom";
        await setProgress({
          phase: "collecting",
          source: "dom",
          message: "El API no alcanzó a responder. Leyendo las tarjetas de la página…",
          detail: lib.errorMessage(error.code, error)
        });
        let domRounds = 0;
        rawReviews = await collectDom(lib, () => cancelled(), async ({ round, collected }) => {
          domRounds = round;
          await setProgress({
            phase: "collecting",
            source: "dom",
            pages: round,
            reviewsCollected: collected,
            message: `Desplazamiento ${round} · ${collected} tarjetas`,
            detail: lib.sourceDetail("dom")
          });
        });
        flags = { limitFellBack: false, datesFellBack: false, pages: domRounds, total: rawReviews.length };
        if (!rawReviews.length) throw error;
      }

      if (source === "api") {
        enrichRawFromVisibleDom(lib, rawReviews);
      }

      const allNormalized = rawReviews.map((raw) => lib.normalizeReview(raw)).filter(Boolean);
      const mergedScanned = lib.mergeScannedReviews(existingScanned, allNormalized);
      try {
        await chrome.storage.local.set({ [lib.STORAGE_KEYS.scannedReviews]: mergedScanned });
      } catch {
        /* ignore cache quota issues */
      }

      const prepared = lib.prepareReviews(rawReviews, {
        clientFromMs: range.clientFromMs,
        clientToMs: range.clientToMs,
        syncedIds
      });
      const collectedAt = new Date().toISOString();
      const payload = lib.buildPayload({
        businessUnit: businessUnitId,
        collectedAt,
        reviews: prepared
      });
      try {
        await callState("cache-delivery", {
          payload,
          pending: {
            statuses: {},
            businessUnit: businessUnitId,
            collectedAt,
            source,
            pages: flags.pages || 0,
            total: flags.total ?? null,
            limitFellBack: Boolean(flags.limitFellBack),
            datesFellBack: Boolean(flags.datesFellBack)
          }
        });
      } catch {
        /* Download and retry need this cache. The error path below still explains it. */
      }

      await setProgress({
        phase: prepared.length ? "sending" : "done",
        source,
        pages: flags.pages || 0,
        reviewsCollected: prepared.length,
        total: flags.total ?? null,
        limitFellBack: Boolean(flags.limitFellBack),
        datesFellBack: Boolean(flags.datesFellBack),
        pending: prepared.length,
        reviewStatuses: prepared.length
          ? Object.fromEntries(prepared.map((r) => [String(r.id), "pending"]))
          : {},
        message: prepared.length
          ? `Se recolectaron ${prepared.length} reviews. Enviando…`
          : "No hay reviews nuevas para enviar.",
        detail: lib.sourceDetail(source, flags)
      });

      if (!prepared.length) {
        if (send) {
          await chrome.runtime.sendMessage({
            type: "commit-sync",
            businessUnitId,
            newestCreatedAt: null,
            newestReviewId: null,
            sentCount: 0
          });
        }
        await callState("set-new-reviews", {
          detection: {
            status: "up_to_date",
            newCount: 0,
            hasMore: false,
            latest: null,
            checkedAt: new Date().toISOString()
          }
        });
        await finish({
          phase: "done",
          source,
          reviewsCollected: 0,
          message: send ? "No hay reviews nuevas para enviar." : "Escaneo completado.",
          detail: lib.sourceDetail(source, flags)
        });
        if (mergedScanned.length) {
          unmountBanner();
          await openAnalyzerWithCached(lib, mergedScanned);
        }
        return;
      }

      if (!send) {
        await callState("set-new-reviews", {
          detection: {
            status: "up_to_date",
            newCount: 0,
            hasMore: false,
            latest: mergedScanned[0] ? lib.summarizeReview(mergedScanned[0]) : null,
            checkedAt: new Date().toISOString()
          }
        });
        await finish({
          phase: "done",
          source,
          pages: flags.pages || 0,
          reviewsCollected: prepared.length,
          pending: prepared.length,
          message: `Listo. ${prepared.length} reviews escaneadas y listas para exportar.`,
          detail: "No se envió nada a Remesita. Puedes analizar o exportar JSON."
        });
        if (mergedScanned.length) {
          unmountBanner();
          await openAnalyzerWithCached(lib, mergedScanned);
        }
        return;
      }

      let response;
      try {
        response = await chrome.runtime.sendMessage({ type: "deliver" });
      } catch (error) {
        response = { ok: false, handled: false, code: "NETWORK", message: error?.message };
      }
      if (!response?.ok) {
        if (!response?.handled) {
          await setProgress({
            phase: "error",
            source,
            errors: 1,
            canRetry: true,
            reviewsCollected: prepared.length,
            pages: flags.pages || 0,
            message: lib.deliveryErrorMessage({
              status: response?.status,
              code: response?.code || "SEND"
            }),
            detail: lib.strings.popup.deliveryDetail,
            finishedAt: new Date().toISOString()
          });
        }
        try {
          await callState("clear-collecting");
        } catch {
          /* The popup reads progress, which already describes the delivery failure. */
        }
        return;
      }
      try {
        await callState("clear-collecting");
      } catch {
        /* deliverPending already cleared the in-progress flag on success. */
      }
      if (mergedScanned.length) {
        unmountBanner();
        await openAnalyzerWithCached(lib, mergedScanned);
      }
    } catch (error) {
      await fail(error);
    }
  }

  function enrichRawFromVisibleDom(lib, rawReviews) {
    try {
      const cards = document.querySelectorAll(lib.CONFIG.dom.card);
      if (!cards?.length) return;
      const byId = new Map();
      cards.forEach((card) => {
        const fields = lib.readCard(card, lib.CONFIG.dom);
        if (fields?.id) byId.set(String(fields.id), fields);
      });
      if (!byId.size) return;

      for (const raw of rawReviews || []) {
        if (!raw || typeof raw !== "object" || raw.id == null) continue;
        const domFields = byId.get(String(raw.id));
        if (!domFields) continue;
        if (!lib.extractAuthorName(raw) && domFields.authorName) {
          raw.consumer = { ...(raw.consumer || {}), displayName: domFields.authorName };
        }
        if (domFields.hasReply && raw.hasReply !== true && !raw.companyReply && !raw.reply) {
          raw.hasReply = true;
          if (domFields.replyText || domFields.replyDate) {
            raw.companyReply = {
              text: domFields.replyText || null,
              createdAt: domFields.replyDate ? lib.parseFlexibleDate(domFields.replyDate) : null
            };
          }
        }
      }
    } catch {
      /* DOM enrichment is best-effort only */
    }
  }

  /* ---- Proactive /reviews detection and in-page Remesita banner ---- */

  function formatReviewDate(iso) {
    if (!iso) return "";
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return "";
    try {
      return new Intl.DateTimeFormat("es-MX", { dateStyle: "medium" }).format(new Date(time));
    } catch {
      return "";
    }
  }

  function detectionKey(detection) {
    if (!detection) return null;
    return `${detection.status}:${detection.latest?.id || "none"}:${detection.newCount}`;
  }

  async function isRemesitaAuthenticated(lib) {
    const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.auth);
    return lib.authIsUsable(stored[lib.STORAGE_KEYS.auth]);
  }

  async function waitForTrustpilotSession(lib, maxWaitMs = 15000) {
    let session = await readSession();
    if (lib.hasSession(session)) return session;

    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (!lib.isReviewsPageUrl(window.location.href)) return null;
      window.postMessage({ source: EXT, type: "hello" }, window.location.origin);
      await sleep(600);
      session = await readSession();
      if (lib.hasSession(session)) return session;
    }
    return null;
  }

  function ensureNunitoSansFont() {
    if (nunitoLoadPromise) return nunitoLoadPromise;
    if (typeof FontFace !== "function" || !document?.fonts?.add) return Promise.resolve();

    const descriptors = [
      {
        path: "fonts/nunito-sans-latin-ext.woff2",
        unicodeRange: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF",
      },
      {
        path: "fonts/nunito-sans-latin.woff2",
        unicodeRange: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
      },
    ];

    nunitoLoadPromise = Promise.all(
      descriptors.map(async ({ path, unicodeRange }) => {
        const res = await fetch(chrome.runtime.getURL(path));
        if (!res.ok) throw new Error(`Failed to fetch ${path}: ${res.status}`);
        const buffer = await res.arrayBuffer();
        const face = new FontFace("Nunito Sans", buffer, {
          style: "normal",
          weight: "400 800",
          stretch: "100%",
          display: "swap",
          unicodeRange,
        });
        document.fonts.add(face);
        await face.load();
      })
    ).catch((err) => {
      nunitoLoadPromise = null;
      console.warn("[Remesita] Failed to load Nunito Sans font face:", err);
    });

    return nunitoLoadPromise;
  }

  function ensureBanner() {
    if (bannerHost && bannerRefs) return bannerRefs;
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return null;
    void ensureNunitoSansFont();

    bannerHost = document.createElement("div");
    bannerHost.id = "remesita-review-prompt-host";
    bannerHost.style.cssText = "position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; display: block;";
    const shadow = bannerHost.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        font-family: "Nunito Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        color: #0b2c38;
        font-size: 14px;
        line-height: 1.4;
      }
      *, *::before, *::after { box-sizing: border-box; }
      button, input, textarea, select { font-family: inherit; }
      [hidden] { display: none !important; }
      .card {
        width: 368px;
        max-width: calc(100vw - 32px);
        font-family: "Nunito Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        background: #ffffff;
        border: 1.5px solid #00677e;
        border-radius: 12px;
        box-shadow: 0 18px 42px -10px rgba(7, 23, 31, 0.28), 0 4px 12px rgba(0, 103, 126, 0.14);
        padding: 14px 16px;
        display: grid;
        gap: 10px;
      }
      .top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .logo {
        width: 34px;
        height: 34px;
        border-radius: 8px;
        flex: none;
        display: block;
      }
      .eyebrow {
        margin: 0;
        font-size: 10.5px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #00677e;
      }
      .heading {
        margin: 1px 0 0;
        font-size: 14.5px;
        font-weight: 700;
        color: #0b2c38;
        line-height: 1.25;
      }
      .top-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: 999px;
        background: #e2f4f8;
        border: 1px solid #9ad8ea;
        color: #00677e;
        font-size: 11px;
        font-weight: 700;
        white-space: nowrap;
      }
      .close-btn {
        appearance: none;
        background: transparent;
        border: 0;
        color: #4a6b78;
        font-size: 18px;
        line-height: 1;
        padding: 4px 6px;
        border-radius: 6px;
        cursor: pointer;
      }
      .close-btn:hover {
        background: #ecf2f5;
        color: #0b2c38;
      }
      .desc {
        margin: 0;
        font-size: 13px;
        color: #254b59;
        line-height: 1.4;
      }
      .preview {
        background: #f2f8fa;
        border: 1px solid #b3c8d2;
        border-radius: 8px;
        padding: 9px 11px;
        display: grid;
        gap: 3px;
      }
      .preview-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        color: #00677e;
        font-weight: 700;
      }
      .preview-author {
        color: #0b2c38;
        font-weight: 650;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .preview-date {
        color: #4a6b78;
        font-weight: 500;
        margin-left: auto;
        white-space: nowrap;
      }
      .preview-title {
        margin: 0;
        font-size: 12.5px;
        color: #254b59;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .status-box {
        margin: 0;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12.5px;
        font-weight: 550;
        background: #f2f8fa;
        border: 1px solid #b3c8d2;
        color: #0b2c38;
      }
      .status-box[data-tone="ok"] {
        background: #e2f4f8;
        border-color: #9ad8ea;
        color: #00677e;
      }
      .status-box[data-tone="error"] {
        background: #fdecec;
        border-color: #f5c2c6;
        color: #b4232c;
      }
      .status-box[data-tone="warn"] {
        background: #fef3e2;
        border-color: #f2d19e;
        color: #92520e;
      }
      .bar {
        height: 5px;
        background: #d4e4ec;
        border-radius: 99px;
        overflow: hidden;
      }
      .bar-fill {
        display: block;
        height: 100%;
        width: 0;
        background: linear-gradient(90deg, #00677e, #56c6e6);
        transition: width 0.2s ease;
      }
      .bar[data-indeterminate="true"] .bar-fill {
        width: 35%;
        animation: rm-slide 1.1s ease-in-out infinite;
      }
      @keyframes rm-slide {
        0% { transform: translateX(-120%); }
        100% { transform: translateX(320%); }
      }
      .stats {
        margin: 0;
        font-size: 12px;
        color: #4a6b78;
      }
      .actions {
        display: flex;
        gap: 8px;
        justify-content: flex-end;
        flex-wrap: wrap;
      }
      button.primary, button.secondary {
        appearance: none;
        font: inherit;
        font-size: 13px;
        font-weight: 650;
        border-radius: 7px;
        padding: 8px 13px;
        cursor: pointer;
        border: 1px solid transparent;
      }
      button.primary {
        background: #00677e;
        color: #ffffff;
      }
      button.primary:hover:not(:disabled) {
        background: #005266;
      }
      button.secondary {
        background: #ffffff;
        color: #00677e;
        border-color: #00677e;
      }
      button.secondary:hover:not(:disabled) {
        background: #e6f4f8;
      }
      button:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
    `;

    const card = document.createElement("section");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Remesita Review Manager");
    card.innerHTML = `
      <div class="top">
        <div class="brand">
          <img class="logo" alt="Remesita" width="34" height="34" />
          <div>
            <p class="eyebrow">Remesita Review Manager</p>
            <h2 class="heading"></h2>
          </div>
        </div>
        <div class="top-actions">
          <span class="pill" hidden></span>
          <button class="close-btn" type="button" aria-label="Cerrar">×</button>
        </div>
      </div>
      <p class="desc"></p>
      <div class="preview" hidden>
        <div class="preview-meta">
          <span class="preview-stars"></span>
          <span class="preview-author"></span>
          <span class="preview-date"></span>
        </div>
        <p class="preview-title"></p>
      </div>
      <div class="status-box" hidden></div>
      <div class="bar" hidden><span class="bar-fill"></span></div>
      <p class="stats" hidden></p>
      <div class="actions">
        <button class="secondary btn-dismiss" type="button"></button>
        <button class="secondary btn-stop" type="button" hidden>Detener</button>
        <button class="secondary btn-retry" type="button" hidden>Reintentar</button>
        <button class="primary btn-login" type="button" hidden>Iniciar sesión en Remesita</button>
        <button class="secondary btn-scan-only" type="button" hidden>Escanear y abrir panel</button>
        <button class="primary btn-start" type="button">Recolectar y enviar</button>
      </div>
    `;

    card.querySelector(".logo").src = chrome.runtime.getURL("icons/logo.svg");
    shadow.appendChild(style);
    shadow.appendChild(card);
    rootTarget.appendChild(bannerHost);

    bannerRefs = {
      card,
      heading: card.querySelector(".heading"),
      pill: card.querySelector(".pill"),
      closeBtn: card.querySelector(".close-btn"),
      desc: card.querySelector(".desc"),
      preview: card.querySelector(".preview"),
      previewStars: card.querySelector(".preview-stars"),
      previewAuthor: card.querySelector(".preview-author"),
      previewDate: card.querySelector(".preview-date"),
      previewTitle: card.querySelector(".preview-title"),
      statusBox: card.querySelector(".status-box"),
      bar: card.querySelector(".bar"),
      barFill: card.querySelector(".bar-fill"),
      stats: card.querySelector(".stats"),
      dismissBtn: card.querySelector(".btn-dismiss"),
      stopBtn: card.querySelector(".btn-stop"),
      retryBtn: card.querySelector(".btn-retry"),
      loginBtn: card.querySelector(".btn-login"),
      scanOnlyBtn: card.querySelector(".btn-scan-only"),
      startBtn: card.querySelector(".btn-start")
    };

    const dismiss = () => {
      if (activeDetection) {
        bannerDismissedKey = detectionKey(activeDetection);
      }
      bannerInitiated = false;
      unmountBanner();
    };

    bannerRefs.closeBtn.addEventListener("click", dismiss);
    bannerRefs.dismissBtn.addEventListener("click", dismiss);

    bannerRefs.loginBtn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "open-options" });
    });

    bannerRefs.scanOnlyBtn.addEventListener("click", async () => {
      bannerInitiated = true;
      bannerRefs.scanOnlyBtn.disabled = true;
      bannerRefs.startBtn.disabled = true;
      renderBannerProgress({
        phase: "collecting",
        message: "Escaneando reviews para el panel…",
        sent: 0,
        duplicates: 0,
        pending: 0
      });
      try {
        const res = await chrome.runtime.sendMessage({ type: "collect", send: false, onlyNew: false });
        if (!res?.ok) {
          bannerRefs.scanOnlyBtn.disabled = false;
          bannerRefs.startBtn.disabled = false;
          renderBannerProgress({
            phase: "error",
            code: res?.code || "SEND",
            message: res?.message || res?.text || (res?.code === "BUSY"
              ? "Ya hay una recolección en curso."
              : "No se pudo iniciar el escaneo."),
            canRetry: false
          });
        }
      } catch (error) {
        bannerRefs.scanOnlyBtn.disabled = false;
        bannerRefs.startBtn.disabled = false;
        renderBannerProgress({
          phase: "error",
          message: error?.message || "No se pudo iniciar el escaneo.",
          canRetry: false
        });
      }
    });

    bannerRefs.startBtn.addEventListener("click", async () => {
      const onlyNew = activeDetection?.status === "new";
      bannerInitiated = true;
      bannerRefs.startBtn.disabled = true;
      bannerRefs.scanOnlyBtn.disabled = true;
      renderBannerProgress({
        phase: "collecting",
        message: "Iniciando recolección de reviews…",
        sent: 0,
        duplicates: 0,
        pending: 0
      });
      try {
        const res = await chrome.runtime.sendMessage({ type: "collect", send: true, onlyNew });
        if (!res?.ok) {
          bannerRefs.startBtn.disabled = false;
          bannerRefs.scanOnlyBtn.disabled = false;
          renderBannerProgress({
            phase: "error",
            code: res?.code || "SEND",
            message: res?.message || res?.text || (res?.code === "BUSY"
              ? "Ya hay una recolección en curso."
              : "No se pudo iniciar la recolección."),
            canRetry: false
          });
        }
      } catch (error) {
        bannerRefs.startBtn.disabled = false;
        bannerRefs.scanOnlyBtn.disabled = false;
        renderBannerProgress({
          phase: "error",
          message: error?.message || "No se pudo iniciar la recolección.",
          canRetry: false
        });
      }
    });

    bannerRefs.stopBtn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "stop" });
    });

    bannerRefs.retryBtn.addEventListener("click", async () => {
      bannerRefs.retryBtn.disabled = true;
      try {
        await chrome.runtime.sendMessage({ type: "deliver" });
      } finally {
        if (bannerRefs?.retryBtn) bannerRefs.retryBtn.disabled = false;
      }
    });

    return bannerRefs;
  }

  function unmountBanner() {
    if (bannerHost) {
      bannerHost.remove();
      bannerHost = null;
      bannerRefs = null;
    }
    bannerState = "hidden";
  }

  function renderBannerPrompt(detection, loggedIn = false) {
    const refs = ensureBanner();
    if (!refs || !detection) return;

    bannerState = "prompt";
    const isNew = detection.status === "new";
    const latest = detection.latest;

    refs.heading.textContent = isNew
      ? (loggedIn ? "Hay reviews nuevas sin enviar" : "Hay reviews nuevas en Trustpilot")
      : (loggedIn ? "¿Quieres recolectar las reviews y enviarlas?" : "¿Quieres abrir el Analizador Pro?");

    if (isNew) {
      const countText = detection.hasMore
        ? `${detection.newCount}+ nuevas`
        : `${detection.newCount} ${detection.newCount === 1 ? "nueva" : "nuevas"}`;
      refs.pill.textContent = countText;
      refs.pill.hidden = false;
      refs.desc.textContent = loggedIn
        ? "¿Quieres recolectarlas y enviarlas a Remesita ahora?"
        : "¿Quieres escanearlas para revisarlas o exportarlas en el Analizador Pro?";
    } else {
      refs.pill.hidden = true;
      const total = Number(detection.totalCount);
      if (loggedIn) {
        refs.desc.textContent = Number.isFinite(total) && total > 0
          ? `Detectamos ${total} reviews en Trustpilot Business listas para sincronizar con Remesita.`
          : "Detectamos la sección de reviews de Trustpilot Business lista para sincronizar con Remesita.";
      } else {
        refs.desc.textContent = Number.isFinite(total) && total > 0
          ? `Detectamos ${total} reviews en Trustpilot Business listas para analizar o exportar.`
          : "Detectamos la sección de reviews de Trustpilot Business lista para analizar o exportar.";
      }
    }

    if (latest) {
      refs.preview.hidden = false;
      refs.previewStars.textContent = latest.stars != null ? `★ ${latest.stars}` : "★";
      refs.previewAuthor.textContent = latest.author || "Cliente";
      refs.previewDate.textContent = formatReviewDate(latest.createdAt);
      refs.previewTitle.textContent = latest.title || "";
      refs.previewTitle.hidden = !latest.title;
    } else {
      refs.preview.hidden = true;
    }

    refs.statusBox.hidden = true;
    refs.bar.hidden = true;
    refs.stats.hidden = true;
    refs.stopBtn.hidden = true;
    refs.retryBtn.hidden = true;
    refs.loginBtn.hidden = true;
    refs.scanOnlyBtn.hidden = false;
    refs.scanOnlyBtn.disabled = false;
    refs.startBtn.hidden = false;
    refs.startBtn.disabled = false;
    if (loggedIn) {
      refs.startBtn.className = "primary btn-start";
      refs.startBtn.textContent = "Recolectar y enviar";
      refs.scanOnlyBtn.className = "secondary btn-scan-only";
      refs.scanOnlyBtn.textContent = "Solo abrir panel";
    } else {
      refs.scanOnlyBtn.className = "primary btn-scan-only";
      refs.scanOnlyBtn.textContent = "Escanear y abrir panel";
      refs.startBtn.className = "secondary btn-start";
      refs.startBtn.textContent = "Enviar por API";
    }
    refs.dismissBtn.hidden = false;
    refs.dismissBtn.textContent = "Ahora no";
  }

  function renderBannerProgress(progress) {
    if (!progress) return;
    const phase = progress.phase || "idle";
    const running = phase === "collecting" || phase === "sending";
    if (!bannerHost && !bannerInitiated && !running) return;

    const refs = ensureBanner();
    if (!refs) return;

    bannerState = running ? "running" : "result";
    refs.preview.hidden = true;
    refs.pill.hidden = true;
    refs.statusBox.hidden = false;
    refs.statusBox.textContent = progress.message || (running ? "Procesando reviews…" : "");
    refs.statusBox.dataset.tone = phase === "error"
      ? "error"
      : phase === "done"
        ? "ok"
        : phase === "stopped"
          ? "warn"
          : "neutral";

    if (running) {
      refs.heading.textContent = phase === "sending" ? "Enviando a Remesita…" : "Recolectando reviews…";
      refs.desc.textContent = progress.detail || "No cierres esta pestaña mientras termina el envío.";
      refs.bar.hidden = false;
      const total = Number(progress.total);
      const collected = Number(progress.reviewsCollected ?? 0);
      if (Number.isFinite(total) && total > 0) {
        refs.bar.dataset.indeterminate = "false";
        refs.barFill.style.width = `${Math.min(100, Math.round((collected / total) * 100))}%`;
      } else {
        refs.bar.dataset.indeterminate = "true";
        refs.barFill.style.width = "";
      }
      refs.stats.hidden = false;
      refs.stats.textContent = `Enviadas: ${progress.sent ?? 0} · Duplicadas: ${progress.duplicates ?? 0} · Pendientes: ${progress.pending ?? 0}`;
      refs.startBtn.hidden = true;
      refs.scanOnlyBtn.hidden = true;
      refs.loginBtn.hidden = true;
      refs.retryBtn.hidden = true;
      refs.dismissBtn.hidden = true;
      refs.stopBtn.hidden = false;
    } else {
      refs.heading.textContent = phase === "done"
        ? "Sincronización completada"
        : phase === "stopped"
          ? "Recolección detenida"
          : "Error en la sincronización";
      refs.desc.textContent = progress.detail || "";
      refs.bar.hidden = true;
      refs.stats.hidden = false;
      refs.stats.textContent = `Enviadas: ${progress.sent ?? 0} · Duplicadas: ${progress.duplicates ?? 0} · Fallidas: ${progress.failed ?? 0}`;
      refs.stopBtn.hidden = true;
      refs.startBtn.hidden = true;
      refs.scanOnlyBtn.hidden = true;
      refs.loginBtn.hidden = !(phase === "error" && (progress.code === "LOGIN_REQUIRED" || progress.code === "AUTH"));
      refs.retryBtn.hidden = !progress.canRetry;
      refs.dismissBtn.hidden = false;
      refs.dismissBtn.textContent = "Cerrar";
      if (phase === "done") {
        bannerInitiated = false;
      }
    }
  }

  function syncBannerFromProgress(progress) {
    if (!progress) return;
    if (analyzerController?.isOpen()) {
      unmountBanner();
      return;
    }
    if (bannerHost || bannerInitiated) {
      renderBannerProgress(progress);
    }
  }

  async function checkReviewsStatus({ force = false } = {}) {
    if (checkInFlight) return;
    let lib;
    try {
      lib = await loadLib();
    } catch {
      return;
    }

    if (!lib.isReviewsPageUrl(window.location.href)) {
      activeDetection = null;
      unmountBanner();
      return;
    }

    checkInFlight = true;
    try {
      const state = await callState("read-progress");
      const phase = state?.progress?.phase;
      if (state?.collecting?.startedAt && (phase === "collecting" || phase === "sending")) {
        syncBannerFromProgress(state.progress);
        return;
      }

      const session = await waitForTrustpilotSession(lib);
      if (!lib.hasSession(session)) return;
      if (!lib.isReviewsPageUrl(window.location.href)) return;

      const limit = CONFIG_PAGE_LIMIT(lib);
      const url = lib.buildSearchUrl({
        businessUnitId: session.businessUnitId,
        limit,
        offset: 0
      });
      const headers = {
        accept: "application/json",
        ...(session.replayHeaders || {}),
        authorization: session.authorization
      };

      let result;
      try {
        result = await pageFetch(url, { headers });
      } catch {
        return;
      }
      if (Number(result?.status) !== 200 || !Array.isArray(result?.body?.results)) return;

      const stored = await chrome.storage.local.get([
        lib.STORAGE_KEYS.auth,
        lib.STORAGE_KEYS.lastSync,
        lib.STORAGE_KEYS.syncedIds,
        lib.STORAGE_KEYS.scannedReviews
      ]);
      const loggedIn = lib.authIsUsable(stored[lib.STORAGE_KEYS.auth]);
      let baselineLastSync = stored[lib.STORAGE_KEYS.lastSync] || null;
      let baselineSyncedIds = stored[lib.STORAGE_KEYS.syncedIds] || [];
      const scannedReviews = Array.isArray(stored[lib.STORAGE_KEYS.scannedReviews])
        ? stored[lib.STORAGE_KEYS.scannedReviews]
        : [];
      if (
        !loggedIn
        && !baselineLastSync?.newestReviewId
        && !baselineLastSync?.newestCreatedAt
        && !baselineSyncedIds.length
        && scannedReviews.length > 0
      ) {
        const localNewest = lib.newestReviewSummary(scannedReviews);
        baselineLastSync = localNewest
          ? { newestReviewId: localNewest.id, newestCreatedAt: localNewest.createdAt }
          : null;
        baselineSyncedIds = scannedReviews.map((r) => r.id);
      }

      const detection = lib.detectNewReviews(result.body.results, {
        lastSync: baselineLastSync,
        syncedIds: baselineSyncedIds,
        totalCount: result.body.count ?? null,
        pageLimit: limit
      });
      activeDetection = detection;
      await callState("set-new-reviews", { detection });

      if (detection.status === "initial" || detection.status === "new") {
        const key = detectionKey(detection);
        if (bannerState === "result" && !force) return;
        if (force || key !== bannerDismissedKey) {
          renderBannerPrompt(detection, loggedIn);
        }
      } else if (detection.status === "up_to_date") {
        if (bannerState === "prompt") {
          unmountBanner();
        }
      }
    } finally {
      checkInFlight = false;
    }
  }

  function CONFIG_PAGE_LIMIT(lib) {
    return lib.CONFIG.trustpilot.pageLimit || 20;
  }

  function scheduleCheck(delayMs = 400) {
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = null;
      void checkReviewsStatus();
    }, delayMs);
  }

  function ensureAnalyzerController(lib) {
    ensureNunitoSansFont();
    if (analyzerController) return analyzerController;
    analyzerController = lib.createProAnalyzerController({
      getLogoUrl: () => chrome.runtime.getURL("icons/logo.svg"),
      onGenerateReply: async ({ authorName, text, stars }) => {
        try {
          return await chrome.runtime.sendMessage({
            type: "generate-reply",
            authorName,
            text,
            stars
          });
        } catch (error) {
          return { ok: false, message: error?.message || "No se pudo conectar con Remesita." };
        }
      },
      onPublishReply: async ({ review, message }) => {
        try {
          let session = await readSession();
          if (!lib.hasSession(session)) {
            window.postMessage({ source: EXT, type: "hello" }, window.location.origin);
            await sleep(300);
            session = await readSession();
          }
          const publishRes = await lib.publishTrustpilotReply({
            reviewId: review?.id,
            message,
            authorization: session?.authorization,
            replayHeaders: session?.replayHeaders,
            fetchImpl: pageFetch
          });
          if (!publishRes.ok) {
            if (publishRes.code === "TOKEN_EXPIRED") {
              await callState("clear-auth");
            }
            return publishRes;
          }

          const updatedReview = {
            ...review,
            hasReply: true,
            reply: {
              text: publishRes.replyText,
              date: publishRes.repliedAt,
              authorName: null
            }
          };

          const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.scannedReviews);
          const existing = Array.isArray(stored[lib.STORAGE_KEYS.scannedReviews])
            ? stored[lib.STORAGE_KEYS.scannedReviews]
            : [];
          const merged = lib.mergeScannedReviews(existing, [updatedReview]);
          await chrome.storage.local.set({ [lib.STORAGE_KEYS.scannedReviews]: merged });
          analyzerController?.setReviews(merged);

          let syncRes = null;
          try {
            syncRes = await chrome.runtime.sendMessage({
              type: "sync-review-reply",
              review: updatedReview
            });
          } catch {
            syncRes = { ok: false };
          }

          return {
            ok: true,
            repliedAt: publishRes.repliedAt,
            replyText: publishRes.replyText,
            syncedToRemesita: Boolean(syncRes?.ok),
            syncAuthRequired: syncRes?.code === "LOGIN_REQUIRED" || syncRes?.code === "AUTH"
          };
        } catch (error) {
          return { ok: false, message: error?.message || "No se pudo publicar la respuesta en Trustpilot." };
        }
      },
      onOpenLogin: async () => {
        try {
          await chrome.runtime.sendMessage({ type: "open-options" });
        } catch {
          /* ignore */
        }
      },
      onStopCollect: async () => {
        try {
          await chrome.runtime.sendMessage({ type: "stop" });
        } catch {
          /* ignore */
        }
      },
      onScanOnly: async () => {
        try {
          const res = await chrome.runtime.sendMessage({ type: "collect", send: false, onlyNew: false });
          if (!res?.ok) {
            analyzerController?.setProgress({
              phase: "error",
              code: res?.code || "SEND",
              message: res?.message || lib.errorMessage(res?.code || "SEND"),
              detail: "",
              finishedAt: new Date().toISOString()
            });
          }
        } catch (error) {
          analyzerController?.setProgress({
            phase: "error",
            code: "SEND",
            message: lib.errorMessage("SEND"),
            detail: error?.message || "No se pudo iniciar el escaneo.",
            finishedAt: new Date().toISOString()
          });
        }
      },
      onRescan: async () => {
        try {
          const res = await chrome.runtime.sendMessage({ type: "collect", send: true, onlyNew: false });
          if (!res?.ok) {
            analyzerController?.setProgress({
              phase: "error",
              code: res?.code || "SEND",
              message: res?.message || lib.errorMessage(res?.code || "SEND"),
              detail: "",
              finishedAt: new Date().toISOString()
            });
          }
        } catch (error) {
          analyzerController?.setProgress({
            phase: "error",
            code: "SEND",
            message: lib.errorMessage("SEND"),
            detail: error?.message || "No se pudo iniciar el escaneo.",
            finishedAt: new Date().toISOString()
          });
        }
      },
      onExportJson: (items) => {
        const json = JSON.stringify({ exportedAt: new Date().toISOString(), reviews: items || [] }, null, 2);
        const blob = new Blob([json], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const stamp = new Date().toISOString().slice(0, 10);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `remesita-reviews-${stamp}.json`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 15000);
      }
    });
    return analyzerController;
  }

  async function hydrateAnalyzerSyncState(lib, ctrl) {
    if (!ctrl) return;
    try {
      ctrl.setAuthenticated(await isRemesitaAuthenticated(lib));
    } catch {
      /* ignore */
    }
    try {
      const localStored = await chrome.storage.local.get(lib.STORAGE_KEYS.syncedIds);
      const ids = Array.isArray(localStored?.[lib.STORAGE_KEYS.syncedIds])
        ? localStored[lib.STORAGE_KEYS.syncedIds]
        : [];
      ctrl.setSyncedIds(ids);
    } catch {
      /* ignore */
    }
    try {
      const sessionStored = await chrome.storage.session.get(lib.STORAGE_KEYS.progress);
      ctrl.setProgress(sessionStored?.[lib.STORAGE_KEYS.progress] || null);
    } catch {
      /* ignore */
    }
  }

  function destroyAnalyzer() {
    if (analyzerController) {
      analyzerController.destroy();
      analyzerController = null;
    }
  }

  async function openAnalyzerWithCached(lib, overrideList = null) {
    if (!lib.isReviewsPageUrl(window.location.href)) return;
    let list = overrideList;
    if (!Array.isArray(list)) {
      const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.scannedReviews);
      list = Array.isArray(stored[lib.STORAGE_KEYS.scannedReviews]) ? stored[lib.STORAGE_KEYS.scannedReviews] : [];
    }
    if (!list.length) return;
    const ctrl = ensureAnalyzerController(lib);
    await hydrateAnalyzerSyncState(lib, ctrl);
    ctrl.open(list);
  }

  async function showAnalyzerPillIfCached(lib) {
    if (!lib.isReviewsPageUrl(window.location.href)) return;
    const stored = await chrome.storage.local.get(lib.STORAGE_KEYS.scannedReviews);
    const list = Array.isArray(stored[lib.STORAGE_KEYS.scannedReviews]) ? stored[lib.STORAGE_KEYS.scannedReviews] : [];
    const ctrl = ensureAnalyzerController(lib);
    await hydrateAnalyzerSyncState(lib, ctrl);
    if (!ctrl.isOpen()) {
      ctrl.collapse(list);
    }
  }

  async function handleAuthOrRouteChange() {
    try {
      const lib = await loadLib();
      if (!lib.isReviewsPageUrl(window.location.href)) {
        activeDetection = null;
        bannerInitiated = false;
        unmountBanner();
        destroyAnalyzer();
        return;
      }
      analyzerController?.setAuthenticated(await isRemesitaAuthenticated(lib));
      void showAnalyzerPillIfCached(lib);
      scheduleCheck(300);
    } catch {
      /* ignore */
    }
  }

  function installProactiveWatcher() {
    const startChecks = async () => {
      try {
        const lib = await loadLib();
        await showAnalyzerPillIfCached(lib);
      } catch {
        /* ignore */
      }
      scheduleCheck(600);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => { void startChecks(); }, { once: true });
    } else {
      void startChecks();
    }

    const onUrlChange = () => {
      if (window.location.href === lastUrl) return;
      lastUrl = window.location.href;
      bannerDismissedKey = null;
      activeDetection = null;
      void handleAuthOrRouteChange();
    };

    window.addEventListener("popstate", onUrlChange);
    window.addEventListener("hashchange", onUrlChange);
    setInterval(onUrlChange, 1000);

    pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void checkReviewsStatus();
      }
    }, CHECK_POLL_MS);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        scheduleCheck(500);
      }
    });
  }
})();
