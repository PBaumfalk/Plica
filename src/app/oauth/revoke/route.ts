/** Token-Widerruf (RFC 7009). Unbekannte Tokens sind kein Fehler. */
import { rateLimit } from "@/server/lib/ratelimit";
import { clientIp, ipKey } from "@/server/lib/request";
import { mcpEnabled, notFound, oauthError, oauthJson, readParams } from "@/server/oauth/http";
import { revokeToken } from "@/server/oauth/service";

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  if (!rateLimit(`oauth-revoke:${ipKey(clientIp(req.headers))}`, 30, 60_000).ok) return oauthJson({ error: "slow_down", error_description: "Zu viele Anfragen." }, 429);
  try {
    const b = await readParams(req);
    await revokeToken(b?.token);
    return oauthJson({});
  } catch (e) {
    return oauthError(e);
  }
}
