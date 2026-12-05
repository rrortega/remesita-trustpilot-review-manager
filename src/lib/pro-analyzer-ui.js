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
  onRescan = async () => {},
  onExportJson = () => {}
} = {}) {
  let host = null;
  let shadow = null;
  let mode = "destroyed"; // "destroyed" | "collapsed" | "open"
  let reviews = [];
  let state = {
    replyFilter: "all",
    starFilter: "all",
    query: "",
    sort: "newest",
    visibleCount: PAGE_SIZE
  };
  const drafts = new Map(); // id -> { open, loading, text, error, copied }

  let refs = null;

  function ensureHost() {
    if (host && shadow && refs) return refs;
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return null;

    host = document.createElement("div");
    host.id = "remesita-pro-analyzer-host";
    host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483640; pointer-events: none;";
    shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        font-family: "DM Sans", "Avenir Next", "Segoe UI", system-ui, sans-serif;
        color: #0b2c38;
      }
      *, *::before, *::after { box-sizing: border-box; }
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
        font: inherit;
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
        background: radial-gradient(ellipse 80% 35% at 50% -10%, rgba(86, 198, 230, 0.22) 0%, transparent 70%), #ecf2f5;
        display: grid;
        grid-template-rows: auto 1fr;
        overflow: hidden;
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

      .body {
        overflow-y: auto;
        padding: 20px 24px 48px;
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
        grid-template-columns: 28px 1fr 30px;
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
        height: 6px;
        background: #dce9ef;
        border-radius: 99px;
        overflow: hidden;
      }
      .star-fill {
        height: 100%;
        background: #00677e;
        border-radius: 99px;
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
            <button class="btn btn-accent btn-rescan" type="button">Rescanear y enviar</button>
            <button class="btn btn-outline-light btn-export" type="button">Exportar JSON</button>
            <button class="btn btn-outline-light btn-collapse" type="button">Ver Trustpilot original</button>
          </div>
        </header>
        <div class="body">
          <div class="container">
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
      rescanBtn: wrapper.querySelector(".btn-rescan"),
      exportBtn: wrapper.querySelector(".btn-export"),
      collapseBtn: wrapper.querySelector(".btn-collapse"),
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
    refs.rescanBtn.addEventListener("click", () => {
      void onRescan();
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
      const pct = stats.total > 0 ? Math.round((count / stats.total) * 100) : 0;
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

  async function triggerGenerate(review) {
    const entry = drafts.get(review.id) || { open: true, loading: false, text: "", error: "", copied: false };
    entry.open = true;
    entry.loading = true;
    entry.error = "";
    entry.copied = false;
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
      } else {
        entry.error = result?.message || "No se pudo generar la respuesta con IA.";
      }
    } catch (error) {
      entry.loading = false;
      entry.error = error?.message || "No se pudo conectar con Remesita.";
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
    const aiBtn = document.createElement("button");
    aiBtn.type = "button";
    aiBtn.className = isReplied ? "btn btn-secondary" : "btn btn-primary";
    aiBtn.disabled = Boolean(draft?.loading);
    aiBtn.textContent = draft?.loading
      ? "Generando respuesta…"
      : (isReplied ? "Sugerir nueva respuesta IA" : "Generar respuesta con IA");
    aiBtn.addEventListener("click", () => {
      void triggerGenerate(review);
    });
    actions.appendChild(aiBtn);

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
      textarea.placeholder = draft.loading ? "Generando sugerencia con Remesita AI…" : "Respuesta sugerida…";
      textarea.value = draft.text || "";
      textarea.disabled = Boolean(draft.loading);
      textarea.addEventListener("input", () => {
        draft.text = textarea.value;
        draft.copied = false;
      });
      composer.appendChild(textarea);

      if (draft.error) {
        const errEl = document.createElement("p");
        errEl.className = "composer-error";
        errEl.textContent = draft.error;
        composer.appendChild(errEl);
      }

      const compActions = document.createElement("div");
      compActions.className = "composer-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn btn-primary";
      copyBtn.disabled = Boolean(draft.loading) || !String(draft.text || "").trim();
      copyBtn.textContent = draft.copied ? "¡Copiada!" : "Copiar respuesta";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(draft.text || "");
          draft.copied = true;
          renderList();
        } catch {
          textarea.select();
        }
      });

      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.className = "btn btn-secondary";
      regenBtn.disabled = Boolean(draft.loading);
      regenBtn.textContent = "Regenerar";
      regenBtn.addEventListener("click", () => {
        void triggerGenerate(review);
      });

      const hideBtn = document.createElement("button");
      hideBtn.type = "button";
      hideBtn.className = "btn btn-secondary";
      hideBtn.textContent = "Cerrar borrador";
      hideBtn.addEventListener("click", () => {
        draft.open = false;
        renderList();
      });

      compActions.append(copyBtn, regenBtn, hideBtn);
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
        : "Todavía no hay reviews escaneadas. Pulsa Rescanear y enviar.";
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

  function render() {
    if (mode === "destroyed") return;
    if (!ensureHost()) return;
    const stats = computeReviewStats(reviews);

    if (mode === "collapsed") {
      refs.workspace.hidden = true;
      refs.launcher.hidden = false;
      refs.launcherBadge.textContent = `${stats.unreplied} sin responder`;
      return;
    }

    refs.launcher.hidden = true;
    refs.workspace.hidden = false;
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
    isOpen() {
      return mode === "open";
    },
    destroy() {
      mode = "destroyed";
      if (host) {
        host.remove();
        host = null;
        shadow = null;
        refs = null;
      }
    }
  };
}
