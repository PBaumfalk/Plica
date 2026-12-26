/** Dynamische Client-Registrierung (RFC 7591): nur öffentliche Clients mit PKCE. */
import { rateLimit } from "@/server/lib/ratelimit";
import { clientIp, ipKey } from "@/server/lib/request";
import { mcpEnabled, notFound, oauthError, oauthJson, readJsonBody } from "@/server/oauth/http";
import { OAuthError, registerClient } from "@/server/oauth/service";

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  // Öffentlich und ohne Anmeldung: eigenes, enges Limit
  const rl = rateLimit(`oauth-register:${ipKey(clientIp(req.headers))}`, 10, 3600_000);
  if (!rl.ok) return oauthJson({ error: "slow_down", error_description: "Zu viele Registrierungen. Bitte später erneut versuchen." }, 429, { "retry-after": String(rl.retryAfter) });
  try {
    const body = await readJsonBody(req, 20_000);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "Erwartet ein JSON-Objekt.");
    return oauthJson(await registerClient(body as Record<string, unknown>), 201);
  } catch (e) {
    return oauthError(e);
  }
}
