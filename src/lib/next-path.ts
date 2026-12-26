/**
 * Rücksprungziel nach der Anmeldung: nur Pfade dieser Instanz – kein Schema,
 * kein //host, keine Steuerzeichen, Backslashes oder Punktsegmente.
 * Isomorph (Server und Browser).
 */
/**
 * Längste Rücksprungadresse zur OAuth-Zustimmung. /oauth/authorize lehnt längere
 * Anfragen vorab ab (400), damit der Rücksprung nach der Anmeldung nie abgeschnitten wird.
 */
export const OAUTH_NEXT_MAX = 2000;

export function safeNextPath(v: unknown): string {
  // OAuth-Anfragen von KI-Assistenten sind lang (Rücksprungadresse, state, PKCE)
  const max = typeof v === "string" && v.startsWith("/oauth/authorize?") ? OAUTH_NEXT_MAX : 500;
  if (typeof v !== "string" || v.length > max || !v.startsWith("/") || v.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(v)) return "/";
  if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(v)) return "/";
  try {
    const base = new URL("http://plica.invalid");
    const u = new URL(v, base);
    const out = u.pathname + u.search + u.hash;
    return u.origin === base.origin && !out.startsWith("//") ? out : "/";
  } catch {
    return "/";
  }
}

/** Ziel, das kein Seitenwechsel innerhalb der App ist (Route-Handler), braucht eine volle Navigation. */
export const needsFullNavigation = (next: string) => next.startsWith("/oauth/");
