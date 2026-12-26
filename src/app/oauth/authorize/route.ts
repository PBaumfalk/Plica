/**
 * OAuth-Autorisierung mit Zustimmungsseite. GET zeigt die Seite (oder leitet
 * zur Anmeldung), POST nimmt die Entscheidung entgegen.
 *
 * Fehler bei GET werden nie an die Rücksprungadresse weitergeleitet: Per
 * dynamischer Registrierung kann jeder eine beliebige https-Adresse eintragen,
 * PLICA würde sonst zur offenen Weiterleitung (RFC 9700, 4.11.1).
 */
import { OAUTH_NEXT_MAX } from "@/lib/next-path";
import { audit } from "@/server/audit";
import { viewerForToken } from "@/server/auth/session";
import { config } from "@/server/config";
import { safeEqual } from "@/server/lib/crypto";
import { rateLimit } from "@/server/lib/ratelimit";
import { clientIp, ipKey, sameOrigin } from "@/server/lib/request";
import { consentCsp, consentPage, htmlPage, mcpEnabled, messagePage, notFound, readParams, sessionToken } from "@/server/oauth/http";
import { approve, checkAuthorize, consentCsrf, denyRedirect, grantableScopes, pickAuthorizeParams, roleCanWrite, scopeString } from "@/server/oauth/service";

const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

const INVALID = "Das Programm hat eine ungültige Anmeldeanfrage geschickt. Bitte die Verbindung dort neu einrichten.";

export async function GET(req: Request) {
  if (!mcpEnabled()) return notFound();
  const url = new URL(req.url);
  if (!rateLimit(`oauth-authorize:${ipKey(clientIp(req.headers))}`, 60, 60_000).ok) return htmlPage(429, messagePage("Zu viele Anfragen", "Bitte einen Moment warten und erneut versuchen."));
  const params = pickAuthorizeParams((k) => url.searchParams.get(k));
  // Rücksprung nach der Anmeldung: nur die bekannten Parameter, und nie länger als safeNextPath zulässt
  const nextPath = `/oauth/authorize?${new URLSearchParams(params as Record<string, string>).toString()}`;
  if (nextPath.length > OAUTH_NEXT_MAX) return htmlPage(400, messagePage("Anfrage ungültig", `${INVALID} (Anfrage zu lang.)`));
  const check = await checkAuthorize(params);
  if (!check.ok) return htmlPage(400, messagePage("Anfrage ungültig", check.fatal ? check.message : `${INVALID} (${check.message})`));

  const token = sessionToken(req);
  const viewer = await viewerForToken(token);
  if (!viewer || viewer.mfaPending || !token) {
    // Zurück hierher nach der Anmeldung – über SSO, wenn eingerichtet, sonst über die Anmeldeseite
    const next = encodeURIComponent(nextPath);
    const app = config().APP_URL;
    if (viewer?.mfaPending) return redirect(`${app}/login/zwei-faktor?next=${next}`);
    return redirect(config().oidc ? `${app}/api/auth/oidc/start?next=${next}` : `${app}/login?next=${next}`);
  }
  if (!viewer.workspace || !viewer.role) return htmlPage(403, messagePage("Kein Workspace", "Dein Konto gehört zu keinem Workspace. Bitte lass dich zuerst einladen."));

  const c = check.value;
  const scopes = grantableScopes(c.scopes, viewer.role);
  const fields: Record<string, string> = {
    response_type: "code",
    client_id: c.client.id,
    redirect_uri: c.redirectUri,
    code_challenge: c.codeChallenge,
    code_challenge_method: "S256",
    scope: scopeString(c.scopes),
    workspace: viewer.workspace.id,
  };
  if (c.state !== undefined) fields.state = c.state;
  if (c.resource !== undefined) fields.resource = c.resource;
  fields.csrf = consentCsrf(token, { clientId: c.client.id, redirectUri: c.redirectUri, codeChallenge: c.codeChallenge, workspaceId: viewer.workspace.id });
  const target = new URL(c.redirectUri);
  return htmlPage(
    200,
    consentPage({
      clientName: c.client.name,
      redirectHost: target.host,
      userName: viewer.user.name,
      userEmail: viewer.user.email,
      workspaceName: viewer.workspace.name,
      write: scopes.has("write"),
      writeDenied: c.scopes.has("write") && !roleCanWrite(viewer.role),
      fields,
    }),
    consentCsp(target.origin),
  );
}

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  if (!rateLimit(`oauth-consent:${ipKey(clientIp(req.headers))}`, 30, 60_000).ok) return htmlPage(429, messagePage("Zu viele Anfragen", "Bitte einen Moment warten und erneut versuchen."));
  const body = await readParams(req);
  if (!body) return htmlPage(400, messagePage("Anfrage ungültig", INVALID));
  const params = pickAuthorizeParams((k) => body[k]);
  const check = await checkAuthorize(params);
  if (!check.ok && check.fatal) return htmlPage(400, messagePage("Anfrage ungültig", check.message));

  const token = sessionToken(req);
  const viewer = await viewerForToken(token);
  if (!viewer || viewer.mfaPending || !token || !viewer.workspace || !viewer.role) return htmlPage(401, messagePage("Nicht angemeldet", "Die Anmeldung ist abgelaufen. Bitte die Verbindung im Programm erneut starten."));
  // Formular ohne eigenen Header: CSRF über das HMAC-Feld (an die Sitzung gebunden) und den Origin
  const expected = consentCsrf(token, { clientId: params.client_id ?? "", redirectUri: params.redirect_uri ?? "", codeChallenge: params.code_challenge ?? "", workspaceId: viewer.workspace.id });
  if (!sameOrigin(req) || body.workspace !== viewer.workspace.id || !safeEqual(body.csrf ?? "", expected)) {
    return htmlPage(403, messagePage("Anfrage abgewiesen", "Die Bestätigung kam nicht von dieser Seite oder der Workspace wurde inzwischen gewechselt. Bitte die Verbindung im Programm erneut starten."));
  }
  if (!check.ok) return redirect(check.redirect, 303);

  const c = check.value;
  if (body.decision === "allow") {
    const location = await approve(c, viewer.user.id, viewer.workspace.id, viewer.role);
    await audit({ workspaceId: viewer.workspace.id, userId: viewer.user.id, action: "mcp.consent_given", targetType: "oauth_client", targetId: c.client.id, meta: { client: c.client.name, scope: scopeString(grantableScopes(c.scopes, viewer.role)) } });
    return redirect(location, 303);
  }
  if (body.decision === "deny") {
    await audit({ workspaceId: viewer.workspace.id, userId: viewer.user.id, action: "mcp.consent_denied", targetType: "oauth_client", targetId: c.client.id, meta: { client: c.client.name } });
    return redirect(denyRedirect(c), 303);
  }
  return htmlPage(400, messagePage("Anfrage ungültig", "Bitte Zulassen oder Ablehnen wählen."));
}
