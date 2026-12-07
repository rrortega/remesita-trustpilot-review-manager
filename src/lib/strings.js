/** User-facing copy. The extension UI is es-MX; keep this file in Spanish. */

export const strings = {
  popup: {
    idle: "Listo para recolectar.",
    signedOut: "Modo local (sin sesión en Remesita). Puedes recolectar y exportar.",
    connecting: "Conectando con la pestaña de reviews…",
    noToken: "Sin token — recarga el panel",
    tokenReady: "Token listo",
    downloadEmpty: "Todavía no hay reviews para descargar.",
    retry: "Reintentar envío",
    deliveryDetail: "Las reviews siguen guardadas. Reintenta el envío o descarga el JSON."
  },
  options: {
    saved: "Configuración guardada.",
    permissionDenied: "Chrome no concedió permiso para ese sitio. Sin ese permiso no se pueden enviar los lotes.",
    debugEmpty: "Todavía no hay peticiones registradas. Activa el modo, recarga el panel de reviews y deja que cargue la lista.",
    copied: "Registro copiado.",
    cleared: "Registro borrado.",
    tokenMissing: "Todavía no",
    tokenReady: "Capturado"
  }
};

const ERRORS = {
  ENDPOINT_REQUIRED: "El endpoint es obligatorio.",
  ENDPOINT_URL: "La URL del endpoint no es válida. Usa http o https.",
  BATCH: "El tamaño de lote debe estar entre 1 y 500.",
  PAGE_LIMIT: "Las reviews por petición deben estar entre 1 y 100.",
  DATE: "La fecha no es válida.",
  DATE_ORDER: "La fecha inicial no puede ser posterior a la final.",
  AUTH_VALUE: "Falta el valor del encabezado de autenticación.",
  AUTH_NAME: "Falta el nombre del encabezado de autenticación.",
  AUTH_NAME_FORMAT: "El nombre del encabezado tiene caracteres no válidos.",
  NO_SESSION: "No hay token de sesión. Recarga el panel de reviews (businessapp.b2b.trustpilot.com/reviews) y espera a que aparezca la lista.",
  TOKEN_EXPIRED: "El token expiró (401). Recarga el panel de reviews e inténtalo de nuevo.",
  FORBIDDEN: "Trustpilot respondió 403. Esta cuenta no puede leer esas reviews.",
  NO_TAB: "Abre la sección de reviews en Trustpilot Business y vuelve a intentar.",
  BUSY: "Ya hay una recolección en curso.",
  NO_PERMISSION: "Falta el permiso para el endpoint. Ábrelo en Configuración y guarda de nuevo.",
  RATE_LIMIT: "Trustpilot limitó las peticiones (429). Espera un momento y reintenta.",
  SHAPE: "La respuesta del API no trae results y count. Revisa el modo de depuración y config.js.",
  DOM_EMPTY: "No se encontraron tarjetas de reviews en la página.",
  NETWORK: "No se pudo conectar. Revisa la red o el endpoint.",
  SEND: "El endpoint rechazó un lote.",
  FATAL: "El endpoint rechazó el lote y no se va a reintentar.",
  HTTP: "El API de Trustpilot respondió con error.",
  CANCELLED: "Recolección detenida.",
  MODULE: "No se pudo cargar el código de la extensión. Recárgala en chrome://extensions.",
  LOGIN_REQUIRED: "Inicia sesión en Remesita desde Configuración para usar esta acción (IA o envío por API).",
  REMESITA_AUTH: "Sesión de Remesita expirada, vuelve a iniciar sesión."
};

export function errorMessage(code, extra = {}) {
  const base = ERRORS[code] || "Ocurrió un error durante la recolección.";
  if (extra.status && code !== "TOKEN_EXPIRED" && code !== "FORBIDDEN" && code !== "RATE_LIMIT") {
    return `${base} (HTTP ${extra.status})`;
  }
  return base;
}

/** Hostname plus a non-default port, for delivery errors. */
export function endpointHost(endpointUrl) {
  try {
    const url = new URL(endpointUrl);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return "";
  }
}

/**
 * Failure while POSTing an ingest to Remesita. Collection failures stay in errorMessage.
 */
export function deliveryErrorMessage({ status, code } = {}) {
  if (code === "AUTH" || status === 401 || status === 403) return ERRORS.REMESITA_AUTH;
  if (code === "NETWORK") return "No se pudo conectar con Remesita.";
  if (status) return `Remesita respondió con error (HTTP ${status}).`;
  return "Remesita rechazó el envío.";
}

export function sourceDetail(source, { limitFellBack = false, datesFellBack = false, duplicatePage = false } = {}) {
  const parts = [];
  if (source === "dom") {
    parts.push("Fuente: la página (respaldo). Pueden faltar campos; los selectores internos están en config.js.");
  } else if (source === "api") {
    parts.push("Fuente: API de Trustpilot.");
  }
  if (limitFellBack) parts.push("El API rechazó el límite alto; se continúa con 20 por petición.");
  if (datesFellBack) parts.push("El API rechazó el rango de fechas; se filtró en la extensión.");
  if (duplicatePage) {
    parts.push("La paginación repitió una página antes de llegar al total. Revisa el offset en config.js.");
  }
  return parts.join(" ");
}
