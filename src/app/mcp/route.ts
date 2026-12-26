/**
 * MCP über Streamable HTTP, zustandslos: je Anfrage ein neuer Server und
 * Transport, Antworten als JSON. Zugang mit OAuth-Access-Token (plca_…) oder
 * API-Schlüssel (plc_…). GET (SSE-Strom) und DELETE (Sitzung) gibt es nicht.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { eq } from "drizzle-orm";
import { ApiError, authenticate } from "@/server/api/auth";
import { TOKEN_PREFIX } from "@/server/api/tokens";
import { db, schema } from "@/server/db";
import { rateLimit, rateLimited } from "@/server/lib/ratelimit";
import { clientIp, ipKey } from "@/server/lib/request";
import { createMcpServer } from "@/server/mcp/tools";
import { mcpEnabled, mcpUnauthorized, notFound, oauthJson, readJsonBody } from "@/server/oauth/http";
import { ACCESS_PREFIX, principalForAccessToken, type McpPrincipal } from "@/server/oauth/service";

/**
 * Größte Anfrage: Über MCP werden keine Dateien hochgeladen; der größte Eingang ist
 * eine Formular-Definition. 512 KB reichen auch für sehr große Formulare.
 */
const MCP_BODY_LIMIT = 512 * 1024;
/** Fehlversuche ohne gültiges Token je IP und Minute – danach 429 ohne Datenbankabfrage. */
const MCP_FAIL_LIMIT = 30;
/** Alle Anfragen je IP und Minute (über alle Tokens). */
const MCP_IP_LIMIT = 600;

const rpcError = (status: number, code: number, message: string, headers?: Record<string, string>) => oauthJson({ jsonrpc: "2.0", error: { code, message }, id: null }, status, headers);

async function principal(req: Request): Promise<McpPrincipal | Response> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return mcpUnauthorized(false);
  const token = m[1];
  if (token.startsWith(TOKEN_PREFIX)) {
    try {
      const p = await authenticate(req);
      const t = await db.query.apiTokens.findFirst({ where: eq(schema.apiTokens.id, p.tokenId), columns: { name: true } });
      return { kind: "api_token", userId: p.userId, workspaceId: p.workspaceId, role: p.role, scopes: new Set(p.scope === "write" ? ["read", "write"] : ["read"]), credentialId: p.tokenId, clientName: `API-Schlüssel ${t?.name ?? ""}`.trim() };
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) return rpcError(429, -32000, e.message, e.headers);
      if (e instanceof ApiError) return mcpUnauthorized(true, e.message);
      throw e;
    }
  }
  if (!token.startsWith(ACCESS_PREFIX)) return mcpUnauthorized(true, "Unbekanntes Token.");
  const p = await principalForAccessToken(token);
  if (!p) return mcpUnauthorized(true, "Token ungültig, abgelaufen oder widerrufen.");
  return p;
}

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  // Reihenfolge: IP-Limit, Token prüfen, Token-Limit – erst dann den Körper lesen
  const ip = ipKey(clientIp(req.headers));
  const failKey = `mcp-fail:${ip}`;
  const blocked = rateLimited(failKey, MCP_FAIL_LIMIT);
  if (blocked.limited) return rpcError(429, -32000, "Zu viele ungültige Anfragen. Bitte etwas warten.", { "retry-after": String(blocked.retryAfter) });
  const perIp = rateLimit(`mcp-ip:${ip}`, MCP_IP_LIMIT, 60_000);
  if (!perIp.ok) return rpcError(429, -32000, "Zu viele Anfragen. Bitte etwas warten.", { "retry-after": String(perIp.retryAfter) });
  const p = await principal(req);
  if (p instanceof Response) {
    // Ungültige Tokens bekommen keinen eigenen Zähler: es zählt die IP
    if (p.status === 401) rateLimit(failKey, MCP_FAIL_LIMIT, 60_000);
    return p;
  }
  const rl = rateLimit(`mcp:${p.credentialId}`, 300, 60_000);
  if (!rl.ok) return rpcError(429, -32000, "Zu viele Anfragen. Bitte etwas warten.", { "retry-after": String(rl.retryAfter) });
  const body = await readJsonBody(req, MCP_BODY_LIMIT);
  if (body === undefined) return rpcError(400, -32700, `Ungültiger JSON-Körper oder größer als ${MCP_BODY_LIMIT / 1024} KB.`);

  const server = createMcpServer({ principal: p });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(req, { parsedBody: body });
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) {
    console.error("[mcp] Fehler:", e instanceof Error ? e.message : e);
    return rpcError(500, -32603, "Interner Fehler.");
  } finally {
    void transport.close();
    void server.close();
  }
}

const notAllowed = () => (mcpEnabled() ? rpcError(405, -32000, "Methode nicht erlaubt: zustandsloser Server, nur POST.", { allow: "POST" }) : notFound());
export const GET = notAllowed;
export const DELETE = notAllowed;
