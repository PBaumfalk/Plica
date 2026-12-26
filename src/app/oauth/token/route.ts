/** OAuth-Token-Endpunkt: authorization_code (PKCE S256) und refresh_token (Rotation). Nur öffentliche Clients. */
import { rateLimit } from "@/server/lib/ratelimit";
import { clientIp, ipKey } from "@/server/lib/request";
import { mcpEnabled, notFound, oauthError, oauthJson, readParams } from "@/server/oauth/http";
import { exchangeCode, OAuthError, refreshTokens } from "@/server/oauth/service";

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  const rl = rateLimit(`oauth-token:${ipKey(clientIp(req.headers))}`, 60, 60_000);
  if (!rl.ok) return oauthJson({ error: "slow_down", error_description: "Zu viele Anfragen." }, 429, { "retry-after": String(rl.retryAfter) });
  try {
    const b = await readParams(req);
    if (!b) throw new OAuthError("invalid_request", "Ungültiger Anfragekörper.");
    if (b.grant_type === "authorization_code") return oauthJson(await exchangeCode({ code: b.code, redirect_uri: b.redirect_uri, client_id: b.client_id, code_verifier: b.code_verifier, resource: b.resource }));
    if (b.grant_type === "refresh_token") return oauthJson(await refreshTokens({ refresh_token: b.refresh_token, client_id: b.client_id, resource: b.resource }));
    throw new OAuthError("unsupported_grant_type", "Nur authorization_code und refresh_token.");
  } catch (e) {
    return oauthError(e);
  }
}
