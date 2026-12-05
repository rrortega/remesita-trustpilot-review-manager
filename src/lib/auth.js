const TOKEN_FIELDS = ["token", "accessToken", "access_token", "jwt", "idToken", "id_token"];
const TOKEN_KEYS = new Set(TOKEN_FIELDS);

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function stringField(object, keys) {
  if (!object) return null;
  for (const key of keys) {
    const value = object[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function pathJoin(parent, key) {
  return parent ? `${parent}.${key}` : key;
}

function tokenFromContainer(object, path) {
  if (!object || typeof object !== "object") return null;
  for (const key of TOKEN_FIELDS) {
    const value = object[key];
    const field = pathJoin(path, key);
    if (typeof value === "string" && value.trim()) return { token: value.trim(), field };
    if (value && typeof value === "object") {
      const inner = stringField(value, ["value", ...TOKEN_FIELDS]);
      if (inner) {
        const innerKey = TOKEN_FIELDS.find((name) => typeof value[name] === "string" && value[name].trim())
          || (typeof value.value === "string" ? "value" : key);
        return { token: inner, field: pathJoin(field, innerKey) };
      }
    }
  }
  return null;
}

function findToken(value, path = "", depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("rms_")) return { token: trimmed, field: path || "rms_" };
    return null;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findToken(value[index], `${path}[${index}]`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const direct = tokenFromContainer(value, path);
  if (direct) return direct;
  for (const key of Object.keys(value)) {
    if (TOKEN_KEYS.has(key)) continue;
    const found = findToken(value[key], pathJoin(path, key), depth + 1);
    if (found) return found;
  }
  return null;
}

/** Authorization, x-auth-token, or x-access-token. `field` is `header:<name>`. */
export function tokenFromHeaders(headers) {
  const map = {};
  if (!headers) return null;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      map[String(key).toLowerCase()] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const item of headers) {
      if (Array.isArray(item)) map[String(item[0]).toLowerCase()] = item[1];
      else if (item?.name) map[String(item.name).toLowerCase()] = item.value;
    }
  } else if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) map[String(key).toLowerCase()] = value;
  }
  const candidates = ["authorization", "x-auth-token", "x-access-token"];
  for (const name of candidates) {
    const value = map[name];
    if (typeof value !== "string" || !value.trim()) continue;
    const token = name === "authorization" ? value.trim().replace(/^bearer\s+/i, "").trim() : value.trim();
    if (!token) continue;
    return { token, field: `header:${name}` };
  }
  return null;
}

/** Top-level keys and `data.*` keys. Values are never included. */
export function responseKeys(body) {
  const object = asObject(body);
  if (!object) return [];
  const keys = Object.keys(object);
  const nested = asObject(object.data);
  if (nested) {
    for (const key of Object.keys(nested)) keys.push(`data.${key}`);
  }
  return keys;
}

function parseExpiresAt(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        const ms = numeric < 1e12 ? numeric * 1000 : numeric;
        return new Date(ms).toISOString();
      }
    }
    if (!Number.isNaN(Date.parse(trimmed))) return new Date(trimmed).toISOString();
  }
  return null;
}

function expiresAtFrom(body, nested, now) {
  const containers = [body, nested, asObject(body?.session), asObject(nested?.session)].filter(Boolean);
  for (const container of containers) {
    for (const key of ["expiresAt", "expires_at"]) {
      const parsed = parseExpiresAt(container[key]);
      if (parsed) return parsed;
    }
  }
  for (const container of containers) {
    const seconds = Number(
      container.expires_in
      ?? container.expiresIn
      ?? container.absoluteTtlSeconds
      ?? container.absolute_ttl_seconds
    );
    if (Number.isFinite(seconds) && seconds > 0) return new Date(now + seconds * 1000).toISOString();
  }
  return null;
}

function userFrom(body, nested) {
  const user = asObject(body.user) || asObject(body.profile) || asObject(nested?.user) || asObject(nested?.profile);
  if (!user) return null;
  return {
    id: user.id ?? user.userId ?? null,
    identifier: stringField(user, ["email", "identifier", "username"]),
    name: stringField(user, ["name", "displayName"])
  };
}

/**
 * Pull a bearer token out of an undocumented login response.
 * Looks for token, accessToken, access_token, jwt (including token.value),
 * the same names nested under data, result, or session, any rms_ string,
 * and Authorization / x-auth-token response headers.
 */
export function extractLogin(body, now = Date.now(), headers = null) {
  const object = asObject(body);
  const nested = asObject(object?.data);
  const found = (object ? findToken(object) : null) || tokenFromHeaders(headers);
  if (!found?.token) {
    return { ok: false, reason: "shape", keys: responseKeys(object), field: null };
  }
  return {
    ok: true,
    token: found.token,
    field: found.field,
    expiresAt: object ? expiresAtFrom(object, nested, now) : null,
    user: object ? userFrom(object, nested) : null
  };
}

const AUTH_ERROR_MESSAGES = {
  ADMIN_SUPERADMIN_REQUIRED: "Tu cuenta necesita permisos de Superadmin para iniciar sesión aquí.",
  BACKEND_TOTP_ENROLLMENT_REQUIRED: "Debes activar el TOTP de backend en tu cuenta antes de iniciar sesión aquí.",
  ADMIN_TOTP_REQUIRED: "Se requiere el código OTP de 6 dígitos.",
  ADMIN_TOTP_INVALID: "Código OTP inválido o ya utilizado. Espera al siguiente código.",
  ADMIN_INVALID_CREDENTIALS: "Usuario o contraseña inválidos.",
  ADMIN_LOGIN_RATE_LIMITED: "Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.",
  CSRF_ORIGIN_REJECTED: "Solicitud rechazada por origen (CSRF). Verifica la configuración del endpoint."
};

export function loginFailureMessage(status, keys, body = null) {
  const errorCode = stringField(asObject(body?.error), ["code"]) || stringField(asObject(body), ["code"]);
  if (errorCode && AUTH_ERROR_MESSAGES[errorCode]) return AUTH_ERROR_MESSAGES[errorCode];
  if (status === 429) return AUTH_ERROR_MESSAGES.ADMIN_LOGIN_RATE_LIMITED;
  if (status === 400 || status === 401 || status === 403) return "Credenciales u OTP inválidos.";
  if (status === 0) return "No se pudo conectar con Remesita.";
  if (Array.isArray(keys)) {
    const listed = keys.length ? keys.join(", ") : "(ninguno)";
    return `La respuesta de Remesita no trae un token. Campos: ${listed}.`;
  }
  if (status == null) return "No se pudo conectar con Remesita.";
  return `Remesita respondió con error (HTTP ${status}).`;
}
