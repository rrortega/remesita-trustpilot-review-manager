/** Plain Error with a stable `code` the UI maps to Spanish. */
export function codedError(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}
