import { computeReviewStats, filterAndSortReviews } from "./analyzer.js";

const PAGE_SIZE = 30;

function formatDate(iso) {
  if (!iso) return "Sin fecha";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "Sin fecha";
  try {
    return new Intl.DateTimeFormat("es-MX", { dateStyle: "medium" }).format(new Date(time));
  } catch {
    return "Sin fecha";
  }
}

function renderStarsText(stars) {
  const num = Number(stars);
  if (!Number.isFinite(num) || num < 1) return "Sin calificación";
  const rounded = Math.max(1, Math.min(5, Math.round(num)));
  return `${"★".repeat(rounded)}${"☆".repeat(5 - rounded)} (${num.toFixed(1).replace(/\.0$/, "")})`;
}

/**
 * Mounts and manages the Remesita Pro Review Analyzer inside a Shadow DOM overlay on Trustpilot Business.
 * Never mutates Trustpilot's React DOM directly so the user can collapse/expand safely at any time.
 */
export function createProAnalyzerController({
  getLogoUrl = () => "",
  onGenerateReply = async () => ({ ok: false, message: "No disponible" }),
  onPublishReply = async () => ({ ok: false, message: "No disponible" }),
  onScanOnly = async () => {},
  onRescan = async () => {},
  onStopCollect = async () => {},
  onOpenLogin = async () => {},
  onExportJson = () => {}
} = {}) {
  let host = null;
  let shadow = null;
  let mode = "destroyed"; // "destroyed" | "collapsed" | "open"
  let reviews = [];
  let syncProgress = null;
  let syncBannerDismissedKey = null;
  let syncedIdSet = new Set();
  let authenticated = false;
  let state = {
    replyFilter: "all",
    starFilter: "all",
    query: "",
    sort: "newest",
    visibleCount: PAGE_SIZE
  };
  const drafts = new Map(); // id -> { open, loading, publishing, text, error, notice, copied }

  let refs = null;
  let scrollLockState = null;

  function progressKey(progress) {
    return `${progress?.phase || ""}:${progress?.startedAt || ""}:${progress?.finishedAt || ""}`;
  }

  function resolveReviewSyncStatus(reviewId) {
    const id = reviewId == null ? "" : String(reviewId);
    const live = id ? syncProgress?.reviewStatuses?.[id] : null;
    if (live === "sending") return { kind: "sending", label: "Enviando…" };
    if (live === "sent") return { kind: "sent", label: "✓ Enviado" };
    if (live === "duplicate") return { kind: "duplicate", label: "✓ Ya enviado" };
    if (live === "failed") return { kind: "failed", label: "Error al enviar" };
    if (live === "pending" && (syncProgress?.phase === "sending" || syncProgress?.phase === "collecting")) {
      return { kind: "pending", label: "En cola" };
    }
    if (id && syncedIdSet.has(id)) return { kind: "synced", label: "✓ Enviado" };
    return null;
  }

  function applySyncBadge(card, badgeEl, status) {
    if (!badgeEl) return;
    if (!status) {
      badgeEl.hidden = true;
      badgeEl.className = "sync-badge";
      badgeEl.textContent = "";
      card?.classList?.toggle("sync-sending", false);
      return;
    }
    badgeEl.hidden = false;
    badgeEl.className = `sync-badge sync-${status.kind}`;
    badgeEl.textContent = status.label;
    card?.classList?.toggle("sync-sending", status.kind === "sending");
  }

  function updateCardSyncBadges() {
    if (!refs?.cards) return;
    const children = refs.cards.children || [];
    for (const card of children) {
      const id = card?.dataset?.reviewId;
      if (!id) continue;
      const badgeEl = card.querySelector("[data-sync-badge]");
      if (!badgeEl) continue;
      applySyncBadge(card, badgeEl, resolveReviewSyncStatus(id));
    }
  }

  function captureProp(el, prop) {
    return {
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop)
    };
  }

  function restoreProp(el, prop, saved) {
    if (!el?.style || !saved) return;
    if (saved.value) el.style.setProperty(prop, saved.value, saved.priority || "");
    else el.style.removeProperty(prop);
  }

  function setPageScrollLock(locked) {
    const docEl = typeof document !== "undefined" ? document.documentElement : null;
    const body = typeof document !== "undefined" ? document.body : null;

    if (locked) {
      if (scrollLockState || !docEl?.style) return;
      scrollLockState = {
        docEl,
        docOverflow: captureProp(docEl, "overflow"),
        docOverscroll: captureProp(docEl, "overscroll-behavior"),
        body,
        bodyOverflow: body?.style ? captureProp(body, "overflow") : null,
        bodyOverscroll: body?.style ? captureProp(body, "overscroll-behavior") : null
      };
      docEl.style.setProperty("overflow", "hidden", "important");
      docEl.style.setProperty("overscroll-behavior", "none", "important");
      if (body?.style) {
        body.style.setProperty("overflow", "hidden", "important");
        body.style.setProperty("overscroll-behavior", "none", "important");
      }
      return;
    }

    if (!scrollLockState) return;
    const saved = scrollLockState;
    scrollLockState = null;
    restoreProp(saved.docEl, "overflow", saved.docOverflow);
    restoreProp(saved.docEl, "overscroll-behavior", saved.docOverscroll);
    if (saved.body) {
      restoreProp(saved.body, "overflow", saved.bodyOverflow);
      restoreProp(saved.body, "overscroll-behavior", saved.bodyOverscroll);
    }
  }

  function ensureHost() {
    if (host && shadow && refs) return refs;
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return null;

    host = document.createElement("div");
    host.id = "remesita-pro-analyzer-host";
    host.style.cssText = "position: fixed; inset: 0; z-index: 2147483640; pointer-events: none;";
    shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        font-family: "Nunito Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        color: #0b2c38;
        font-size: 14px;
        line-height: 1.45;
      }
      *, *::before, *::after { box-sizing: border-box; }
      button, input, select, textarea { font-family: inherit; }
      [hidden] { display: none !important; }

      .launcher {
        position: fixed;
        left: 20px;
        bottom: 20px;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        background: #00677e;
        color: #ffffff;
        border: 1.5px solid #56c6e6;
        border-radius: 999px;
        padding: 9px 15px 9px 10px;
        box-shadow: 0 14px 30px -8px rgba(7, 23, 31, 0.42);
        cursor: pointer;
        font-family: "Nunito Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        font-size: 13px;
        font-weight: 700;
      }
      .launcher:hover { background: #005266; }
      .launcher-logo {
        width: 24px;
        height: 24px;
        border-radius: 6px;
        display: block;
      }
      .launcher-badge {
        background: #56c6e6;
        color: #04141b;
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 11px;
        font-weight: 800;
      }

      .workspace {
        position: fixed;
        inset: 0;
        pointer-events: auto;
        font-family: "Nunito Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        background: radial-gradient(ellipse 80% 35% at 50% -10%, rgba(86, 198, 230, 0.22) 0%, transparent 70%), #ecf2f5;
        display: grid;
        grid-template-rows: auto auto 1fr;
        overflow: hidden;
        overscroll-behavior: contain;
      }

      .topbar {
        background: #07171f;
        color: #f1f8fb;
        border-bottom: 2px solid #00677e;
        padding: 12px 24px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
      }
      .topbar-brand {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .topbar-logo {
        width: 38px;
        height: 38px;
        border-radius: 9px;
        display: block;
      }
      .topbar-eyebrow {
        margin: 0;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        color: #56c6e6;
      }
      .topbar-title {
        margin: 0;
        font-size: 18px;
        font-weight: 700;
        color: #ffffff;
      }
      .topbar-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }

      .btn {
        appearance: none;
        font: inherit;
        font-size: 13px;
        font-weight: 650;
        border-radius: 7px;
        padding: 8px 13px;
        cursor: pointer;
        border: 1.5px solid transparent;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        text-decoration: none;
      }
      .btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .btn-primary { background: #00677e; color: #ffffff; border-color: #00677e; }
      .btn-primary:hover:not(:disabled) { background: #005266; }
      .btn-accent { background: #56c6e6; color: #04141b; border-color: #56c6e6; }
      .btn-accent:hover:not(:disabled) { background: #74d3ee; }
      .btn-outline-light { background: transparent; color: #f1f8fb; border-color: rgba(86, 198, 230, 0.55); }
      .btn-outline-light:hover:not(:disabled) { background: rgba(86, 198, 230, 0.14); }
      .btn-secondary { background: #ffffff; color: #00677e; border-color: #00677e; }
      .btn-secondary:hover:not(:disabled) { background: #e2f4f8; }
      .btn-xs { font-size: 12px; padding: 4px 10px; border-radius: 6px; }

      .sync-panel {
        background: #ffffff;
        border: 1.5px solid #9ad8ea;
        border-radius: 10px;
        padding: 10px 14px;
        display: grid;
        gap: 8px;
        box-shadow: 0 4px 12px -8px rgba(11, 44, 56, 0.14);
      }
      .sync-panel[data-phase="done"] {
        border-color: #86efac;
        background: #f0fdf4;
      }
      .sync-panel[data-phase="stopped"] {
        border-color: #fcd34d;
        background: #fffbeb;
      }
      .sync-panel[data-phase="error"] {
        border-color: #fca5a5;
        background: #fef2f2;
      }
      .sync-panel-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }
      .sync-panel-info {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .sync-phase-pill {
        font-size: 11px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        padding: 3px 9px;
        border-radius: 999px;
        background: #e2f4f8;
        color: #00677e;
        border: 1px solid #9ad8ea;
      }
      .sync-panel[data-phase="done"] .sync-phase-pill {
        background: #dcfce7;
        color: #15803d;
        border-color: #86efac;
      }
      .sync-panel[data-phase="stopped"] .sync-phase-pill {
        background: #fef3c7;
        color: #b45309;
        border-color: #fcd34d;
      }
      .sync-panel[data-phase="error"] .sync-phase-pill {
        background: #fee2e2;
        color: #b91c1c;
        border-color: #fca5a5;
      }
      .sync-message {
        font-size: 13px;
        font-weight: 700;
        color: #0b2c38;
      }
      .sync-panel-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .sync-bar {
        position: relative;
        height: 6px;
        border-radius: 999px;
        background: #dce9ef;
        overflow: hidden;
      }
      .sync-bar-fill {
        height: 100%;
        width: 0%;
        border-radius: 999px;
        background: linear-gradient(90deg, #00677e 0%, #56c6e6 100%);
        transition: width 180ms ease;
      }
      .sync-bar[data-indeterminate="true"] .sync-bar-fill {
        position: absolute;
        left: 0;
        width: 38%;
        animation: remesita-indeterminate 1.2s ease-in-out infinite;
      }
      @keyframes remesita-indeterminate {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(300%); }
      }
      .sync-meta {
        font-size: 12px;
        color: #254b59;
      }

      .pinned-header {
        padding: 16px 24px 12px;
        border-bottom: 1px solid #d4e3ea;
        background: rgba(236, 242, 245, 0.94);
        backdrop-filter: blur(8px);
        box-shadow: 0 6px 16px -12px rgba(11, 44, 56, 0.25);
        z-index: 2;
        max-height: 55vh;
        overflow-y: auto;
        overscroll-behavior: contain;
      }
      .pinned-header .container {
        gap: 12px;
      }

      .body {
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 16px 24px 48px;
      }
      .container {
        max-width: 1180px;
        margin: 0 auto;
        display: grid;
        gap: 16px;
      }

      .kpi-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
        gap: 12px;
      }
      .kpi {
        background: #ffffff;
        border: 1.5px solid #b3c8d2;
        border-radius: 10px;
        padding: 14px 16px;
        display: grid;
        gap: 6px;
        box-shadow: 0 4px 12px -6px rgba(11, 44, 56, 0.12);
      }
      .kpi.clickable { cursor: pointer; text-align: left; }
      .kpi.clickable:hover { border-color: #00677e; }
      .kpi.highlight { border-color: #00677e; background: #f2f9fc; }
      .kpi.alert { border-color: #d97706; background: #fff9ef; }
      .kpi-label {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: #4a6b78;
      }
      .kpi-value {
        font-size: 26px;
        font-weight: 800;
        color: #0b2c38;
        font-variant-numeric: tabular-nums;
        line-height: 1.1;
      }
      .kpi-sub {
        font-size: 12.5px;
        color: #254b59;
      }

      .star-bars {
        display: grid;
        gap: 4px;
      }
      .star-row {
        display: grid;
        grid-template-columns: 28px 1fr minmax(30px, auto);
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        font-weight: 650;
        background: transparent;
        border: 0;
        padding: 1px 0;
        cursor: pointer;
        color: #0b2c38;
        text-align: left;
      }
      .star-track {
        display: block;
        width: 100%;
        height: 6px;
        background: #dce9ef;
        border-radius: 99px;
        overflow: hidden;
      }
      .star-fill {
        display: block;
        height: 100%;
        background: #00677e;
        border-radius: 99px;
      }
      .star-count {
        text-align: right;
        font-variant-numeric: tabular-nums;
        color: #254b59;
      }

      .toolbar {
        background: #ffffff;
        border: 1.5px solid #b3c8d2;
        border-radius: 10px;
        padding: 12px 14px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      .pills {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      .pill {
        appearance: none;
        font: inherit;
        font-size: 12.5px;
        font-weight: 650;
        padding: 6px 12px;
        border-radius: 999px;
        border: 1.5px solid #b3c8d2;
        background: #ffffff;
        color: #254b59;
        cursor: pointer;
      }
      .pill.active {
        background: #00677e;
        border-color: #00677e;
        color: #ffffff;
      }
      .filters-right {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .control {
        font: inherit;
        font-size: 13px;
        border: 1.5px solid #00677e;
        border-radius: 7px;
        padding: 7px 10px;
        background: #ffffff;
        color: #0b2c38;
      }
      .control:focus {
        outline: none;
        box-shadow: 0 0 0 3px rgba(86, 198, 230, 0.3);
      }
      .search-input { min-width: 220px; }

      .count-line {
        margin: 0;
        font-size: 13px;
        font-weight: 650;
        color: #254b59;
      }

      .cards {
        display: grid;
        gap: 12px;
      }
      .review-card {
        background: #ffffff;
        border: 1.5px solid #b3c8d2;
        border-radius: 10px;
        padding: 16px;
        display: grid;
        gap: 10px;
        box-shadow: 0 4px 12px -8px rgba(11, 44, 56, 0.14);
      }
      .review-card.unreplied {
        border-left: 4px solid #00677e;
      }
      .review-card.critical {
        border-left: 4px solid #d97706;
      }
      .review-card.sync-sending {
        border-color: #00677e;
        box-shadow: 0 0 0 3px rgba(86, 198, 230, 0.28), 0 4px 12px -8px rgba(11, 44, 56, 0.18);
      }
      .card-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }
      .author-block {
        display: grid;
        gap: 2px;
      }
      .author-name {
        font-size: 15px;
        font-weight: 750;
        color: #0b2c38;
      }
      .meta-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        font-size: 12.5px;
        color: #4a6b78;
      }
      .stars-text {
        color: #00677e;
        font-weight: 750;
      }
      .badges {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .status-badge {
        font-size: 11.5px;
        font-weight: 700;
        padding: 3px 9px;
        border-radius: 999px;
      }
      .status-badge.replied {
        background: #e2f4f8;
        border: 1px solid #9ad8ea;
        color: #00677e;
      }
      .status-badge.unreplied {
        background: #fef3e2;
        border: 1px solid #f2d19e;
        color: #92520e;
      }
      .sync-badge {
        font-size: 11.5px;
        font-weight: 700;
        padding: 3px 9px;
        border-radius: 999px;
      }
      .sync-badge.sync-pending {
        background: #f1f5f9;
        border: 1px solid #cbd5e1;
        color: #475569;
      }
      .sync-badge.sync-sending {
        background: #e0f2fe;
        border: 1px solid #38bdf8;
        color: #0369a1;
        animation: remesita-sending-pulse 1.2s ease-in-out infinite;
      }
      .sync-badge.sync-sent {
        background: #dcfce7;
        border: 1px solid #86efac;
        color: #15803d;
      }
      .sync-badge.sync-duplicate,
      .sync-badge.sync-synced {
        background: #e6f6f9;
        border: 1px solid #9ad8ea;
        color: #00677e;
      }
      .sync-badge.sync-failed {
        background: #fee2e2;
        border: 1px solid #fca5a5;
        color: #b91c1c;
      }
      @keyframes remesita-sending-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.65; }
      }
      .review-title {
        margin: 0;
        font-size: 14.5px;
        font-weight: 700;
        color: #0b2c38;
      }
      .review-text {
        margin: 0;
        font-size: 13.5px;
        color: #254b59;
        line-height: 1.5;
        white-space: pre-wrap;
      }
      .existing-reply {
        background: #f2f8fa;
        border: 1px solid #b3c8d2;
        border-left: 3px solid #56c6e6;
        border-radius: 7px;
        padding: 10px 12px;
        display: grid;
        gap: 4px;
      }
      .existing-reply-label {
        font-size: 11.5px;
        font-weight: 700;
        color: #00677e;
      }
      .existing-reply-text {
        margin: 0;
        font-size: 13px;
        color: #254b59;
        white-space: pre-wrap;
      }
      .card-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .composer {
        background: #f2f9fc;
        border: 1.5px solid #00677e;
        border-radius: 8px;
        padding: 12px;
        display: grid;
        gap: 8px;
      }
      .composer textarea {
        width: 100%;
        min-height: 92px;
        resize: vertical;
        font: inherit;
        font-size: 13.5px;
        border: 1.5px solid #00677e;
        border-radius: 6px;
        padding: 9px 11px;
        background: #ffffff;
        color: #0b2c38;
      }
      .composer textarea:focus {
        outline: none;
        box-shadow: 0 0 0 3px rgba(86, 198, 230, 0.3);
      }
      .composer-error {
        margin: 0;
        font-size: 12.5px;
        color: #b4232c;
        font-weight: 600;
      }
      .composer-notice {
        margin: 0;
        padding: 7px 10px;
        border-radius: 6px;
        background: #e2f4f8;
        border: 1px solid #9ad8ea;
        color: #00677e;
        font-size: 12.5px;
        font-weight: 650;
      }
      .composer-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .empty-box {
        background: #ffffff;
        border: 1.5px dashed #b3c8d2;
        border-radius: 10px;
        padding: 28px;
        text-align: center;
        color: #4a6b78;
      }
      .load-more-row {
        display: flex;
        justify-content: center;
        padding-top: 6px;
      }
    `;

    const wrapper = document.createElement("div");
    wrapper.innerHTML = `
      <button class="launcher" type="button" hidden>
        <img class="launcher-logo" alt="Remesita" width="24" height="24" />
        <span class="launcher-label">Analizador Pro</span>
        <span class="launcher-badge">0 sin responder</span>
      </button>
      <div class="workspace" hidden>
        <header class="topbar">
          <div class="topbar-brand">
            <img class="topbar-logo" alt="Remesita" width="38" height="38" />
            <div>
              <p class="topbar-eyebrow">Remesita · Voice of Customer</p>
              <h1 class="topbar-title">Analizador Pro de Reviews</h1>
            </div>
          </div>
          <div class="topbar-actions">
            <button class="btn btn-accent btn-scan-only" type="button">Escanear reviews</button>
            <button class="btn btn-outline-light btn-rescan" type="button">Enviar a Remesita</button>
            <button class="btn btn-outline-light btn-export" type="button">Exportar JSON</button>
            <button class="btn btn-outline-light btn-collapse" type="button">Ver Trustpilot original</button>
          </div>
        </header>
        <div class="pinned-header">
          <div class="container">
            <section class="sync-panel" hidden>
              <div class="sync-panel-top">
                <div class="sync-panel-info">
                  <span class="sync-phase-pill"></span>
                  <span class="sync-message"></span>
                </div>
                <div class="sync-panel-actions">
                  <button class="btn btn-primary btn-xs btn-login-sync" type="button" hidden>Iniciar sesión en Remesita</button>
                  <button class="btn btn-secondary btn-xs btn-stop-sync" type="button" hidden>Detener</button>
                  <button class="btn btn-secondary btn-xs btn-dismiss-sync" type="button" hidden>Cerrar</button>
                </div>
              </div>
              <div class="sync-bar" hidden><div class="sync-bar-fill"></div></div>
              <div class="sync-meta" hidden></div>
            </section>
            <section class="kpi-grid"></section>
            <section class="toolbar">
              <div class="pills">
                <button class="pill" data-reply-filter="all" type="button">Todas</button>
                <button class="pill" data-reply-filter="unreplied" type="button">Sin respuesta</button>
                <button class="pill" data-reply-filter="replied" type="button">Respondidas</button>
                <button class="pill" data-reply-filter="critical_unreplied" type="button">Críticas sin responder</button>
              </div>
              <div class="filters-right">
                <select class="control star-select" aria-label="Filtrar por estrellas">
                  <option value="all">Todas las estrellas</option>
                  <option value="5">5 estrellas</option>
                  <option value="4">4 estrellas</option>
                  <option value="3">3 estrellas</option>
                  <option value="2">2 estrellas</option>
                  <option value="1">1 estrella</option>
                </select>
                <input class="control search-input" type="search" placeholder="Buscar autor o comentario…" aria-label="Buscar reviews" />
                <select class="control sort-select" aria-label="Ordenar">
                  <option value="newest">Más recientes</option>
                  <option value="oldest">Más antiguas</option>
                  <option value="rating_asc">Menor calificación</option>
                  <option value="rating_desc">Mayor calificación</option>
                </select>
              </div>
            </section>
            <p class="count-line"></p>
          </div>
        </div>
        <div class="body">
          <div class="container">
            <section class="cards"></section>
            <div class="load-more-row" hidden>
              <button class="btn btn-secondary btn-load-more" type="button">Cargar más</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const logoUrl = getLogoUrl();
    wrapper.querySelector(".launcher-logo").src = logoUrl;
    wrapper.querySelector(".topbar-logo").src = logoUrl;

    shadow.appendChild(style);
    shadow.appendChild(wrapper);
    rootTarget.appendChild(host);

    refs = {
      launcher: wrapper.querySelector(".launcher"),
      launcherBadge: wrapper.querySelector(".launcher-badge"),
      workspace: wrapper.querySelector(".workspace"),
      scanOnlyBtn: wrapper.querySelector(".btn-scan-only"),
      rescanBtn: wrapper.querySelector(".btn-rescan"),
      exportBtn: wrapper.querySelector(".btn-export"),
      collapseBtn: wrapper.querySelector(".btn-collapse"),
      syncPanel: wrapper.querySelector(".sync-panel"),
      syncPhasePill: wrapper.querySelector(".sync-phase-pill"),
      syncMessage: wrapper.querySelector(".sync-message"),
      loginSyncBtn: wrapper.querySelector(".btn-login-sync"),
      stopSyncBtn: wrapper.querySelector(".btn-stop-sync"),
      dismissSyncBtn: wrapper.querySelector(".btn-dismiss-sync"),
      syncBar: wrapper.querySelector(".sync-bar"),
      syncBarFill: wrapper.querySelector(".sync-bar-fill"),
      syncMeta: wrapper.querySelector(".sync-meta"),
      kpiGrid: wrapper.querySelector(".kpi-grid"),
      pills: Array.from(wrapper.querySelectorAll(".pill")),
      starSelect: wrapper.querySelector(".star-select"),
      searchInput: wrapper.querySelector(".search-input"),
      sortSelect: wrapper.querySelector(".sort-select"),
      countLine: wrapper.querySelector(".count-line"),
      cards: wrapper.querySelector(".cards"),
      loadMoreRow: wrapper.querySelector(".load-more-row"),
      loadMoreBtn: wrapper.querySelector(".btn-load-more")
    };

    refs.launcher.addEventListener("click", () => {
      mode = "open";
      render();
    });
    refs.collapseBtn.addEventListener("click", () => {
      mode = "collapsed";
      render();
    });
    refs.scanOnlyBtn.addEventListener("click", () => {
      void onScanOnly();
    });
    refs.rescanBtn.addEventListener("click", () => {
      void onRescan();
    });
    refs.loginSyncBtn.addEventListener("click", () => {
      void onOpenLogin();
    });
    refs.stopSyncBtn.addEventListener("click", () => {
      void onStopCollect();
    });
    refs.dismissSyncBtn.addEventListener("click", () => {
      syncBannerDismissedKey = progressKey(syncProgress);
      renderSyncPanel();
    });
    refs.exportBtn.addEventListener("click", () => {
      onExportJson(reviews);
    });

    refs.pills.forEach((pill) => {
      pill.addEventListener("click", () => {
        state.replyFilter = pill.dataset.replyFilter || "all";
        state.visibleCount = PAGE_SIZE;
        renderList();
        renderToolbar();
      });
    });

    refs.starSelect.addEventListener("change", () => {
      state.starFilter = refs.starSelect.value || "all";
      state.visibleCount = PAGE_SIZE;
      renderList();
    });

    refs.searchInput.addEventListener("input", () => {
      state.query = refs.searchInput.value || "";
      state.visibleCount = PAGE_SIZE;
      renderList();
    });

    refs.sortSelect.addEventListener("change", () => {
      state.sort = refs.sortSelect.value || "newest";
      state.visibleCount = PAGE_SIZE;
      renderList();
    });

    refs.loadMoreBtn.addEventListener("click", () => {
      state.visibleCount += PAGE_SIZE;
      renderList();
    });

    return refs;
  }

  function renderKpis(stats) {
    refs.kpiGrid.replaceChildren();

    const makeCard = ({ label, value, sub, className = "", onClick = null }) => {
      const el = document.createElement(onClick ? "button" : "div");
      if (onClick) el.type = "button";
      el.className = `kpi ${className} ${onClick ? "clickable" : ""}`.trim();
      const labelEl = document.createElement("span");
      labelEl.className = "kpi-label";
      labelEl.textContent = label;
      const valEl = document.createElement("span");
      valEl.className = "kpi-value";
      valEl.textContent = value;
      const subEl = document.createElement("span");
      subEl.className = "kpi-sub";
      subEl.textContent = sub;
      el.append(labelEl, valEl, subEl);
      if (onClick) el.addEventListener("click", onClick);
      return el;
    };

    refs.kpiGrid.appendChild(makeCard({
      label: "Total analizadas",
      value: String(stats.total),
      sub: `Promedio ${stats.avgRating || 0} ★ · ${stats.positive} pos / ${stats.negative} neg`,
      onClick: () => {
        state.replyFilter = "all";
        state.starFilter = "all";
        state.visibleCount = PAGE_SIZE;
        renderToolbar();
        renderList();
      }
    }));

    refs.kpiGrid.appendChild(makeCard({
      label: "Sin respuesta",
      value: String(stats.unreplied),
      sub: "Click para filtrar pendientes",
      className: "highlight",
      onClick: () => {
        state.replyFilter = "unreplied";
        state.visibleCount = PAGE_SIZE;
        renderToolbar();
        renderList();
      }
    }));

    refs.kpiGrid.appendChild(makeCard({
      label: "Respondidas",
      value: String(stats.replied),
      sub: `Tasa de respuesta: ${stats.replyRate}%`,
      onClick: () => {
        state.replyFilter = "replied";
        state.visibleCount = PAGE_SIZE;
        renderToolbar();
        renderList();
      }
    }));

    refs.kpiGrid.appendChild(makeCard({
      label: "Críticas sin responder",
      value: String(stats.criticalUnreplied),
      sub: "Reviews de 1★ a 3★ pendientes",
      className: stats.criticalUnreplied > 0 ? "alert" : "",
      onClick: () => {
        state.replyFilter = "critical_unreplied";
        state.visibleCount = PAGE_SIZE;
        renderToolbar();
        renderList();
      }
    }));

    const distCard = document.createElement("div");
    distCard.className = "kpi";
    const distLabel = document.createElement("span");
    distLabel.className = "kpi-label";
    distLabel.textContent = "Distribución por estrellas";
    const bars = document.createElement("div");
    bars.className = "star-bars";
    for (let star = 5; star >= 1; star -= 1) {
      const count = stats.starsDistribution[star] || 0;
      const pct = stats.total > 0 ? (count > 0 ? Math.max(2, Math.round((count / stats.total) * 100)) : 0) : 0;
      const row = document.createElement("button");
      row.type = "button";
      row.className = "star-row";
      const starLbl = document.createElement("span");
      starLbl.textContent = `${star}★`;
      const track = document.createElement("span");
      track.className = "star-track";
      const fill = document.createElement("span");
      fill.className = "star-fill";
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      const countEl = document.createElement("span");
      countEl.className = "star-count";
      countEl.textContent = String(count);
      row.append(starLbl, track, countEl);
      row.addEventListener("click", () => {
        state.starFilter = String(star);
        state.visibleCount = PAGE_SIZE;
        renderToolbar();
        renderList();
      });
      bars.appendChild(row);
    }
    distCard.append(distLabel, bars);
    refs.kpiGrid.appendChild(distCard);
  }

  function renderToolbar() {
    refs.pills.forEach((pill) => {
      pill.classList.toggle("active", pill.dataset.replyFilter === state.replyFilter);
    });
    refs.starSelect.value = state.starFilter;
    refs.sortSelect.value = state.sort;
  }

  function getDraft(id) {
    return drafts.get(id) || {
      open: false,
      loading: false,
      publishing: false,
      text: "",
      error: "",
      notice: "",
      copied: false,
      authRequired: false
    };
  }

  async function triggerGenerate(review) {
    const entry = getDraft(review.id);
    entry.open = true;
    entry.loading = true;
    entry.error = "";
    entry.notice = "";
    entry.copied = false;
    entry.authRequired = false;
    drafts.set(review.id, entry);
    renderList();

    try {
      const result = await onGenerateReply({
        id: review.id,
        authorName: review.authorName || "",
        text: [review.title, review.text].filter(Boolean).join(" — "),
        stars: review.stars
      });
      entry.loading = false;
      if (result?.ok && result.text) {
        entry.text = result.text;
        entry.authRequired = false;
      } else {
        entry.authRequired = result?.code === "LOGIN_REQUIRED" || result?.code === "AUTH";
        entry.error = result?.message || "No se pudo generar la respuesta con IA.";
      }
    } catch (error) {
      entry.loading = false;
      entry.authRequired = false;
      entry.error = error?.message || "No se pudo conectar con Remesita.";
    }
    drafts.set(review.id, entry);
    renderList();
  }

  async function triggerPublish(review) {
    const entry = getDraft(review.id);
    const message = String(entry.text || "").trim();
    if (!message || entry.publishing || entry.loading) return;

    entry.open = true;
    entry.publishing = true;
    entry.error = "";
    entry.notice = "";
    entry.authRequired = false;
    drafts.set(review.id, entry);
    renderList();

    try {
      const result = await onPublishReply({ review, message });
      entry.publishing = false;
      if (result?.ok) {
        if (result.syncedToRemesita) {
          entry.notice = "✓ Publicada en Trustpilot y sincronizada con Remesita.";
          entry.authRequired = false;
        } else if (result.syncAuthRequired) {
          entry.notice = "✓ Publicada en Trustpilot. Inicia sesión en Remesita si quieres sincronizarla por API.";
          entry.authRequired = true;
        } else {
          entry.notice = "✓ Publicada en Trustpilot (no se pudo sincronizar con Remesita todavía).";
          entry.authRequired = false;
        }
        drafts.set(review.id, entry);
        render();
        return;
      }
      entry.error = result?.message || "No se pudo publicar la respuesta en Trustpilot.";
    } catch (error) {
      entry.publishing = false;
      entry.error = error?.message || "No se pudo publicar la respuesta en Trustpilot.";
    }
    drafts.set(review.id, entry);
    renderList();
  }

  function buildReviewCard(review) {
    const isReplied = Boolean(review.hasReply || review.reply?.text || review.reply?.date);
    const stars = Number(review.stars);
    const isCritical = !isReplied && Number.isFinite(stars) && stars <= 3;

    const card = document.createElement("article");
    card.className = `review-card ${isReplied ? "replied" : "unreplied"} ${isCritical ? "critical" : ""}`.trim();
    if (review.id != null) card.dataset.reviewId = String(review.id);

    const head = document.createElement("div");
    head.className = "card-head";

    const authorBlock = document.createElement("div");
    authorBlock.className = "author-block";
    const authorEl = document.createElement("span");
    authorEl.className = "author-name";
    authorEl.textContent = review.authorName || "Cliente sin nombre";

    const metaRow = document.createElement("div");
    metaRow.className = "meta-row";
    const starsEl = document.createElement("span");
    starsEl.className = "stars-text";
    starsEl.textContent = renderStarsText(review.stars);
    const dateEl = document.createElement("span");
    dateEl.textContent = formatDate(review.createdAt);
    metaRow.append(starsEl, dateEl);

    if (review.authorCountry) {
      const countryEl = document.createElement("span");
      countryEl.textContent = `· ${String(review.authorCountry).toUpperCase()}`;
      metaRow.appendChild(countryEl);
    }
    if (review.verificationStatus && review.verificationStatus !== "unknown") {
      const verEl = document.createElement("span");
      verEl.textContent = review.isInvited ? "· Invitada" : "· Orgánica";
      metaRow.appendChild(verEl);
    }
    authorBlock.append(authorEl, metaRow);

    const badges = document.createElement("div");
    badges.className = "badges";
    const syncBadge = document.createElement("span");
    syncBadge.setAttribute("data-sync-badge", "true");
    applySyncBadge(card, syncBadge, resolveReviewSyncStatus(review.id));
    badges.appendChild(syncBadge);

    const replyBadge = document.createElement("span");
    replyBadge.className = `status-badge ${isReplied ? "replied" : "unreplied"}`;
    replyBadge.textContent = isReplied ? "✓ Respondida" : "Sin respuesta";
    badges.appendChild(replyBadge);

    head.append(authorBlock, badges);
    card.appendChild(head);

    if (review.title) {
      const titleEl = document.createElement("h3");
      titleEl.className = "review-title";
      titleEl.textContent = review.title;
      card.appendChild(titleEl);
    }

    const bodyEl = document.createElement("p");
    bodyEl.className = "review-text";
    bodyEl.textContent = review.text || "(Sin comentario adicional)";
    card.appendChild(bodyEl);

    if (isReplied && (review.reply?.text || review.reply?.date)) {
      const replyBox = document.createElement("div");
      replyBox.className = "existing-reply";
      const replyLbl = document.createElement("span");
      replyLbl.className = "existing-reply-label";
      replyLbl.textContent = review.reply?.date
        ? `Respuesta publicada (${formatDate(review.reply.date)})`
        : "Respuesta publicada";
      replyBox.appendChild(replyLbl);
      if (review.reply?.text) {
        const replyTxt = document.createElement("p");
        replyTxt.className = "existing-reply-text";
        replyTxt.textContent = review.reply.text;
        replyBox.appendChild(replyTxt);
      }
      card.appendChild(replyBox);
    }

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const draft = drafts.get(review.id);
    const busy = Boolean(draft?.loading || draft?.publishing);

    const aiBtn = document.createElement("button");
    aiBtn.type = "button";
    aiBtn.className = isReplied ? "btn btn-secondary" : "btn btn-primary";
    aiBtn.disabled = busy;
    aiBtn.textContent = draft?.loading
      ? "Generando respuesta…"
      : (isReplied ? "Sugerir nueva respuesta IA" : "Generar respuesta con IA");
    aiBtn.addEventListener("click", () => {
      void triggerGenerate(review);
    });
    actions.appendChild(aiBtn);

    const manualBtn = document.createElement("button");
    manualBtn.type = "button";
    manualBtn.className = "btn btn-secondary";
    manualBtn.disabled = busy;
    manualBtn.textContent = isReplied ? "Editar respuesta" : "Escribir respuesta";
    manualBtn.addEventListener("click", () => {
      const entry = getDraft(review.id);
      entry.open = true;
      entry.error = "";
      entry.notice = "";
      if (!entry.text && isReplied && review.reply?.text) {
        entry.text = review.reply.text;
      }
      drafts.set(review.id, entry);
      renderList();
    });
    actions.appendChild(manualBtn);

    if (review.reviewUrl) {
      const link = document.createElement("a");
      link.className = "btn btn-secondary";
      link.href = review.reviewUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Abrir en Trustpilot";
      actions.appendChild(link);
    }
    card.appendChild(actions);

    if (draft?.open) {
      const composer = document.createElement("div");
      composer.className = "composer";

      const textarea = document.createElement("textarea");
      textarea.placeholder = draft.loading ? "Generando sugerencia con Remesita AI…" : "Escribe o edita la respuesta para Trustpilot…";
      textarea.value = draft.text || "";
      textarea.disabled = busy;
      composer.appendChild(textarea);

      if (draft.error) {
        const errEl = document.createElement("p");
        errEl.className = "composer-error";
        errEl.textContent = draft.error;
        composer.appendChild(errEl);
      }
      if (draft.notice) {
        const noticeEl = document.createElement("p");
        noticeEl.className = "composer-notice";
        noticeEl.textContent = draft.notice;
        composer.appendChild(noticeEl);
      }

      const compActions = document.createElement("div");
      compActions.className = "composer-actions";

      const hasText = Boolean(String(draft.text || "").trim());

      const publishBtn = document.createElement("button");
      publishBtn.type = "button";
      publishBtn.className = "btn btn-primary";
      publishBtn.disabled = busy || !hasText;
      publishBtn.textContent = draft.publishing
        ? "Publicando en Trustpilot…"
        : (isReplied ? "Actualizar respuesta en Trustpilot" : "Publicar en Trustpilot");
      publishBtn.addEventListener("click", () => {
        void triggerPublish(review);
      });

      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.className = "btn btn-secondary";
      regenBtn.disabled = busy;
      regenBtn.textContent = "Regenerar con IA";
      regenBtn.addEventListener("click", () => {
        void triggerGenerate(review);
      });

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn btn-secondary";
      copyBtn.disabled = busy || !hasText;
      copyBtn.textContent = draft.copied ? "¡Copiada!" : "Copiar";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(draft.text || "");
          draft.copied = true;
          renderList();
        } catch {
          textarea.select();
        }
      });

      const hideBtn = document.createElement("button");
      hideBtn.type = "button";
      hideBtn.className = "btn btn-secondary";
      hideBtn.disabled = Boolean(draft.publishing);
      hideBtn.textContent = "Cerrar borrador";
      hideBtn.addEventListener("click", () => {
        draft.open = false;
        renderList();
      });

      textarea.addEventListener("input", () => {
        draft.text = textarea.value;
        draft.copied = false;
        const canSend = Boolean(draft.text.trim());
        publishBtn.disabled = busy || !canSend;
        copyBtn.disabled = busy || !canSend;
      });

      compActions.append(publishBtn, regenBtn, copyBtn, hideBtn);
      if (draft.authRequired && !authenticated) {
        const loginBtn = document.createElement("button");
        loginBtn.type = "button";
        loginBtn.className = "btn btn-primary btn-xs";
        loginBtn.textContent = "Iniciar sesión en Remesita";
        loginBtn.addEventListener("click", () => {
          void onOpenLogin();
        });
        compActions.appendChild(loginBtn);
      }
      composer.appendChild(compActions);
      card.appendChild(composer);
    }

    return card;
  }

  function renderList() {
    if (!refs) return;
    const filtered = filterAndSortReviews(reviews, state);
    const slice = filtered.slice(0, state.visibleCount);
    refs.countLine.textContent = `Mostrando ${slice.length} de ${filtered.length} reviews (${reviews.length} escaneadas)`;

    refs.cards.replaceChildren();
    if (!slice.length) {
      const empty = document.createElement("div");
      empty.className = "empty-box";
      empty.textContent = reviews.length
        ? "No hay reviews que coincidan con estos filtros."
        : "Todavía no hay reviews escaneadas. Pulsa Escanear reviews.";
      refs.cards.appendChild(empty);
    } else {
      const frag = document.createDocumentFragment();
      for (const review of slice) {
        frag.appendChild(buildReviewCard(review));
      }
      refs.cards.appendChild(frag);
    }

    refs.loadMoreRow.hidden = filtered.length <= slice.length;
  }

  function renderSyncPanel() {
    if (!refs) return;
    const progress = syncProgress;
    const phase = progress?.phase || "";
    const running = phase === "collecting" || phase === "sending";

    refs.scanOnlyBtn.disabled = running;
    refs.scanOnlyBtn.textContent = phase === "collecting" ? "Escaneando…" : "Escanear reviews";
    refs.rescanBtn.disabled = running;
    refs.rescanBtn.textContent = phase === "sending" ? "Enviando…" : "Enviar a Remesita";
    refs.loginSyncBtn.hidden = !(
      phase === "error"
      && (progress?.code === "LOGIN_REQUIRED" || progress?.code === "AUTH")
      && !authenticated
    );

    const showable = phase === "collecting" || phase === "sending" || phase === "done" || phase === "error" || phase === "stopped";
    if (!showable || (!running && syncBannerDismissedKey && syncBannerDismissedKey === progressKey(progress))) {
      refs.syncPanel.hidden = true;
      return;
    }

    refs.syncPanel.hidden = false;
    refs.syncPanel.dataset.phase = phase;

    const pillLabels = {
      collecting: "Escaneando",
      sending: "Enviando",
      done: "Completado",
      error: "Error",
      stopped: "Detenido"
    };
    refs.syncPhasePill.textContent = pillLabels[phase] || phase;
    refs.syncMessage.textContent = progress?.message || (
      phase === "collecting"
        ? "Recolectando reviews de Trustpilot…"
        : (phase === "sending" ? "Enviando reviews a Remesita…" : "")
    );

    refs.stopSyncBtn.hidden = !running;
    refs.dismissSyncBtn.hidden = running;

    if (running) {
      refs.syncBar.hidden = false;
      let ratio = null;
      if (phase === "collecting") {
        const total = Number(progress?.total);
        const collected = Number(progress?.reviewsCollected ?? 0);
        if (Number.isFinite(total) && total > 0) {
          ratio = Math.min(100, Math.round((collected / total) * 100));
        }
      } else {
        const total = Number(progress?.reviewsCollected ?? 0);
        const finished = Number(progress?.sent ?? 0) + Number(progress?.duplicates ?? 0) + Number(progress?.failed ?? 0);
        if (Number.isFinite(total) && total > 0) {
          ratio = Math.min(100, Math.round((finished / total) * 100));
        }
      }
      if (ratio != null) {
        refs.syncBar.dataset.indeterminate = "false";
        refs.syncBarFill.style.width = `${ratio}%`;
      } else {
        refs.syncBar.dataset.indeterminate = "true";
        refs.syncBarFill.style.width = "";
      }
    } else {
      refs.syncBar.hidden = true;
      refs.syncBar.dataset.indeterminate = "false";
      refs.syncBarFill.style.width = "";
    }

    const metaParts = [];
    if (progress?.detail) metaParts.push(progress.detail);
    if (phase === "sending" || phase === "done" || phase === "error" || phase === "stopped") {
      const sent = Number(progress?.sent ?? 0);
      const duplicates = Number(progress?.duplicates ?? 0);
      const sending = Number(progress?.sending ?? 0);
      const pending = Number(progress?.pending ?? 0);
      const failed = Number(progress?.failed ?? 0);
      metaParts.push(`Enviadas: ${sent} · Ya existían: ${duplicates} · En curso: ${sending} · Pendientes: ${Math.max(0, pending - sending)} · Fallidas: ${failed}`);
    }
    const metaText = metaParts.filter(Boolean).join(" — ");
    refs.syncMeta.hidden = !metaText;
    refs.syncMeta.textContent = metaText;
  }

  function render() {
    if (mode === "destroyed") return;
    if (!ensureHost()) return;
    const stats = computeReviewStats(reviews);

    if (mode === "collapsed") {
      setPageScrollLock(false);
      refs.workspace.hidden = true;
      refs.launcher.hidden = false;
      refs.launcherBadge.textContent = stats.total > 0 ? `${stats.unreplied} sin responder` : "Abrir panel";
      return;
    }

    setPageScrollLock(true);
    refs.launcher.hidden = true;
    refs.workspace.hidden = false;
    renderSyncPanel();
    renderKpis(stats);
    renderToolbar();
    renderList();
  }

  return {
    open(nextReviews) {
      if (Array.isArray(nextReviews)) reviews = nextReviews;
      mode = "open";
      render();
    },
    collapse(nextReviews) {
      if (Array.isArray(nextReviews)) reviews = nextReviews;
      mode = "collapsed";
      render();
    },
    setReviews(nextReviews) {
      reviews = Array.isArray(nextReviews) ? nextReviews : [];
      if (mode !== "destroyed") render();
    },
    setProgress(progress) {
      syncProgress = progress || null;
      if (syncProgress?.phase === "collecting" || syncProgress?.phase === "sending") {
        syncBannerDismissedKey = null;
      }
      if (mode === "open" && refs) {
        renderSyncPanel();
        updateCardSyncBadges();
      }
    },
    setSyncedIds(ids) {
      syncedIdSet = new Set((ids || []).map(String));
      if (mode === "open" && refs) {
        updateCardSyncBadges();
      }
    },
    setAuthenticated(nextAuth) {
      authenticated = Boolean(nextAuth);
      if (mode === "open" && refs) {
        renderSyncPanel();
        renderList();
      }
    },
    isOpen() {
      return mode === "open";
    },
    destroy() {
      mode = "destroyed";
      setPageScrollLock(false);
      if (host) {
        host.remove();
        host = null;
        shadow = null;
        refs = null;
      }
    }
  };
}
