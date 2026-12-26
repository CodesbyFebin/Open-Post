'use strict';
/**
 * Error-text redaction. Provider error bodies and exception messages can echo back
 * tokens, keys or passwords; nothing that leaves the process (API responses, stored
 * `lastError` / delivery errors, `fallbackReason`) should carry them.
 */
const SECRET_NAME = /(TOKEN|SECRET|KEY|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE)/i;

/** Secret-looking env values, longest first so a short value cannot eat part of a longer one. */
function secretValues(env = process.env) {
  const out = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (!SECRET_NAME.test(k)) continue;
    const s = String(v == null ? '' : v);
    if (s.length >= 6) out.push(s);
  }
  return out.sort((a, b) => b.length - a.length);
}

function redact(text, env = process.env) {
  let s = String(text == null ? '' : text);
  for (const secret of secretValues(env)) s = s.split(secret).join('[redacted]');
  return s
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[redacted]')
    .replace(/((?:access_token|refresh_token|id_token|api[_-]?key|token|secret|password|client_secret|authorization)=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/(:\/\/[^/\s:@]+):[^/\s@]+@/g, '$1:[redacted]@');
}

module.exports = { redact, secretValues };
