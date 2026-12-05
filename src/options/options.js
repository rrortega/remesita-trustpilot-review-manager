import { formatAuthLog } from "../lib/auth-log.js";
import { bindOtpInputs } from "../lib/otp-inputs.js";
import { strings, errorMessage } from "../lib/strings.js";
import { mergeSettings, STORAGE_KEYS, validateSettings, authIsUsable } from "../lib/settings.js";
import { hasSession, tokenHint } from "../lib/session.js";

const form = document.querySelector("#settings");
const flash = document.querySelector("#flash");
const pageLimit = document.querySelector("#page-limit");
const dateFrom = document.querySelector("#date-from");
const dateTo = document.querySelector("#date-to");
const onlyNew = document.querySelector("#only-new");
const enqueue = document.querySelector("#enqueue");
const debug = document.querySelector("#debug");
const businessUnit = document.querySelector("#bu");
const token = document.querySelector("#token");
const seen = document.querySelector("#seen");
const lastSync = document.querySelector("#last-sync");
const lastReview = document.querySelector("#last-review");
const logEl = document.querySelector("#log");
const loginForm = document.querySelector("#login");
const loginError = document.querySelector("#login-error");
const loginLogLink = document.querySelector("#login-log-link");
const enterBtn = document.querySelector("#enter");
const totp = bindOtpInputs(document.querySelector("#totp-group"));
const authLogEl = document.querySelector("#auth-log");
const account = document.querySelector("#account");
const who = document.querySelector("#who");

const when = new Intl.DateTimeFormat("es-MX", { dateStyle: "medium", timeStyle: "short" });

function readForm() {
  return {
    pageLimit: Number(pageLimit.value),
    dateFrom: dateFrom.value,
    dateTo: dateTo.value,
    onlyNewSinceLastSync: onlyNew.checked,
    enqueueAnalysis: enqueue.checked,
    debug: debug.checked
  };
}

function fillForm(settings) {
  pageLimit.value = String(settings.pageLimit);
  dateFrom.value = settings.dateFrom;
  dateTo.value = settings.dateTo;
  onlyNew.checked = settings.onlyNewSinceLastSync;
  enqueue.checked = settings.enqueueAnalysis;
  debug.checked = settings.debug;
}

function show(message, tone) {
  flash.textContent = message;
  flash.dataset.tone = tone || "neutral";
}

function formatLog(entries) {
  if (!entries?.length) return strings.options.debugEmpty;
  return entries
    .map((entry) => {
      const bits = [
        entry.at,
        entry.via,
        entry.method,
        entry.status != null ? String(entry.status) : null,
        entry.hasAuthorization ? "auth" : "sin-auth",
        entry.businessUnitId,
        entry.count != null ? `count=${entry.count}` : null,
        entry.results != null ? `results=${entry.results}` : null,
        entry.topKeys?.length ? `keys=${entry.topKeys.join(",")}` : null,
        entry.url
      ].filter(Boolean);
      return bits.join(" · ");
    })
    .join("\n");
}

async function refreshStatus() {
  const sessionData = await chrome.storage.session.get([STORAGE_KEYS.session, STORAGE_KEYS.debugLog]);
  const localData = await chrome.storage.local.get([STORAGE_KEYS.lastSync, STORAGE_KEYS.auth, STORAGE_KEYS.authLog]);
  const session = sessionData[STORAGE_KEYS.session];
  const sync = localData[STORAGE_KEYS.lastSync];
  const auth = localData[STORAGE_KEYS.auth];
  const loggedIn = authIsUsable(auth);
  loginForm.hidden = loggedIn;
  account.hidden = !loggedIn;
  who.textContent = loggedIn ? `Sesión de ${auth.identifier || "Remesita"}.` : "";
  businessUnit.textContent = session?.businessUnitId || strings.options.tokenMissing;
  if (hasSession(session)) {
    const via = session.via ? ` · ${session.via}` : "";
    token.textContent = `${strings.options.tokenReady} ${tokenHint(session.authorization) || ""}${via}`;
  } else if (session?.businessUnitId) {
    token.textContent = "Falta el token. Recarga el panel de reviews.";
  } else {
    token.textContent = strings.options.tokenMissing;
  }
  seen.textContent = session?.capturedAt ? when.format(new Date(session.capturedAt)) : strings.options.tokenMissing;
  if (sync?.at) {
    const count = sync.sentCount ? ` · ${sync.sentCount} en el último envío` : "";
    lastSync.textContent = `Última sincronización: ${when.format(new Date(sync.at))}${count}`;
  } else {
    lastSync.textContent = "Sin sincronizaciones todavía.";
  }
  if (sync?.newestReviewId || sync?.newestCreatedAt) {
    const details = [
      sync.newestStars != null ? `★ ${sync.newestStars}` : null,
      sync.newestAuthor || null,
      sync.newestCreatedAt && !Number.isNaN(Date.parse(sync.newestCreatedAt))
        ? when.format(new Date(sync.newestCreatedAt))
        : null,
      sync.newestTitle ? `"${sync.newestTitle}"` : null,
      sync.newestReviewId ? `ID ${sync.newestReviewId}` : null
    ].filter(Boolean);
    lastReview.textContent = `Última review recolectada: ${details.join(" · ")}`;
  } else {
    lastReview.textContent = "Todavía no hay una última review registrada.";
  }
  logEl.textContent = formatLog(sessionData[STORAGE_KEYS.debugLog]);
  authLogEl.textContent = formatAuthLog(localData[STORAGE_KEYS.authLog]);
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  if (!totp.isComplete()) {
    loginError.textContent = "Escribe los 6 dígitos del código OTP.";
    totp.focusFirstEmpty();
    return;
  }
  enterBtn.disabled = true;
  totp.setDisabled(true);
  try {
    const response = await chrome.runtime.sendMessage({
      type: "login",
      source: "options",
      identifier: document.querySelector("#identifier").value,
      password: document.querySelector("#password").value,
      totp: totp.getValue()
    });
    document.querySelector("#password").value = "";
    totp.clear();
    if (!response?.ok) {
      loginError.textContent = response?.message || "No se pudo iniciar sesión.";
      loginLogLink.hidden = false;
      await refreshStatus();
      return;
    }
    loginLogLink.hidden = true;
    await refreshStatus();
  } catch (error) {
    loginError.textContent = error?.message || "No se pudo conectar con Remesita.";
    loginLogLink.hidden = false;
  } finally {
    enterBtn.disabled = false;
    totp.setDisabled(false);
  }
});

document.querySelector("#logout").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "logout" });
  await refreshStatus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const next = readForm();
  const code = validateSettings(next);
  if (code) {
    show(errorMessage(code), "error");
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: mergeSettings(next) });
  show(strings.options.saved, "ok");
});

document.querySelector("#refresh").addEventListener("click", () => {
  void refreshStatus();
});

document.querySelector("#copy-log").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(logEl.textContent || "");
    show(strings.options.copied, "ok");
  } catch {
    show("No se pudo copiar el registro.", "error");
  }
});

document.querySelector("#copy-auth-log").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(authLogEl.textContent || "");
    show("Logs de autenticación copiados.", "ok");
  } catch {
    show("No se pudo copiar el registro.", "error");
  }
});

document.querySelector("#clear-auth-log").addEventListener("click", async () => {
  await chrome.storage.local.set({ [STORAGE_KEYS.authLog]: [] });
  authLogEl.textContent = formatAuthLog([]);
  show("Logs de autenticación borrados.", "ok");
});

document.querySelector("#clear-log").addEventListener("click", async () => {
  await chrome.storage.session.set({ [STORAGE_KEYS.debugLog]: [] });
  logEl.textContent = strings.options.debugEmpty;
  show(strings.options.cleared, "ok");
});

document.querySelector("#reset-sync").addEventListener("click", async () => {
  const confirmed = window.confirm("¿Borrar el historial de reviews ya enviadas? La próxima recolección las enviará otra vez.");
  if (!confirmed) return;
  await chrome.storage.local.remove([STORAGE_KEYS.syncedIds, STORAGE_KEYS.lastSync]);
  show("Historial de envío borrado.", "ok");
  await refreshStatus();
});

chrome.storage.onChanged.addListener(() => {
  void refreshStatus();
});

const stored = await chrome.storage.local.get(STORAGE_KEYS.settings);
fillForm(mergeSettings(stored[STORAGE_KEYS.settings]));
await refreshStatus();
