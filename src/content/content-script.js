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
  const pending = new Map();
  let libPromise = null;

  function loadLib() {
    if (!libPromise) libPromise = import(chrome.runtime.getURL("src/lib/index.js"));
    return libPromise;
  }

  function pageFetch(url, { headers }) {
    const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error("Timeout");
        error.code = "NETWORK";
        reject(error);
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      window.postMessage({ source: EXT, type: "fetch", id, url, headers }, window.location.origin);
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
    void runCollect({ send: message.send !== false }).catch((error) => {
      void fail(error);
    });
    return undefined;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.settings) return;
    window.postMessage(
      { source: EXT, type: "set-debug", debug: Boolean(changes.settings.newValue?.debug) },
      window.location.origin
    );
  });

  void announce();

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

  async function runCollect({ send = true } = {}) {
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
        lib.STORAGE_KEYS.syncedIds
      ]);
      const settings = lib.mergeSettings(stored[lib.STORAGE_KEYS.settings]);
      const lastSync = stored[lib.STORAGE_KEYS.lastSync] || null;
      const syncedIds = stored[lib.STORAGE_KEYS.syncedIds] || [];
      const range = lib.resolveRange(settings, lastSync);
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
          pageLimit: settings.pageLimit,
          fromDate: range.apiFrom,
          toDate: range.apiTo,
          clientFromMs: range.clientFromMs,
          clientToMs: range.clientToMs,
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
        message: prepared.length
          ? `Se recolectaron ${prepared.length} reviews. Enviando…`
          : "No hay reviews nuevas para enviar.",
        detail: lib.sourceDetail(source, flags)
      });

      if (!prepared.length) {
        await chrome.runtime.sendMessage({
          type: "commit-sync",
          businessUnitId,
          newestCreatedAt: null,
          newestReviewId: null,
          sentCount: 0
        });
        await finish({
          phase: "done",
          source,
          reviewsCollected: 0,
          message: "No hay reviews nuevas para enviar.",
          detail: lib.sourceDetail(source, flags)
        });
        return;
      }

      if (!send) {
        await finish({
          phase: "done",
          source,
          pages: flags.pages || 0,
          reviewsCollected: prepared.length,
          pending: prepared.length,
          message: `Listo. ${prepared.length} reviews listas para descargar.`,
          detail: "No se envió nada a Remesita. Puedes usar Descargar JSON."
        });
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
    } catch (error) {
      await fail(error);
    }
  }
})();
