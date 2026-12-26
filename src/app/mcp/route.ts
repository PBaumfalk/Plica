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
import { cappedResponse, mcpEnabled, mcpUnauthorized, notFound, oauthJson, readJsonBody } from "@/server/oauth/http";
import { ACCESS_PREFIX, principalForAccessToken, type McpPrincipal } from "@/server/oauth/service";

/**
 * Größte Anfrage: Über MCP werden keine Dateien hochgeladen; der größte Eingang ist
 * eine Formular-Definition. 512 KB reichen auch für sehr große Formulare.
 */
const MCP_BODY_LIMIT = 512 * 1024;
/** Fehlversuche ohne gültiges Token je IP und Minute. Anfragen mit gültigem Token zählen nicht (geteilte Egress-IPs). */
const MCP_FAIL_LIMIT = 30;
/** Ab so vielen Fehlversuchen je IP und Minute: 429 auch für formal gültige Tokens, ohne Datenbankabfrage. */
const MCP_FAIL_HARD_LIMIT = 300;
/** Größte Antwort: eine Datei bis 10 MB als Base64 plus JSON-Hülle. */
const MCP_RESPONSE_LIMIT = 16 * 1024 * 1024;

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

/** Token sieht formal richtig aus – nur dann lohnt eine Datenbankabfrage. */
function plausibleBearer(req: Request): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return !!m && m[1].length <= 200 && (m[1].startsWith(TOKEN_PREFIX) || m[1].startsWith(ACCESS_PREFIX));
}

export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  // Reihenfolge: Token prüfen, dann Limit je Zugang – erst danach den Körper lesen.
  // Ohne gültiges Token zählt die IP; ein gültiges Token kommt auch von einer gesperrten IP durch.
  const ip = ipKey(clientIp(req.headers));
  const failKey = `mcp-fail:${ip}`;
  const blocked = rateLimited(failKey, MCP_FAIL_LIMIT);
  const tooMany = () => rpcError(429, -32000, "Zu viele ungültige Anfragen. Bitte etwas warten.", { "retry-after": String(Math.max(1, rateLimited(failKey, MCP_FAIL_LIMIT).retryAfter)) });
  // Ohne Token: 401 mit Hinweis auf die Anmeldung, ohne Datenbank und ohne Zählung – so beginnt
  // jede Verbindung, auch viele gleichzeitig über die geteilten Adressen eines Assistenten
  if (!req.headers.get("authorization")) return mcpUnauthorized(false);
  if (blocked.limited && (!plausibleBearer(req) || rateLimited(failKey, MCP_FAIL_HARD_LIMIT).limited)) return tooMany();
  const p = await principal(req);
  if (p instanceof Response) {
    if (p.status !== 401) return p;
    const rl = rateLimit(failKey, MCP_FAIL_LIMIT, 60_000);
    return rl.ok ? p : tooMany();
  }
  const rl = rateLimit(`mcp:${p.credentialId}`, 300, 60_000);
  if (!rl.ok) return rpcError(429, -32000, "Zu viele Anfragen. Bitte etwas warten.", { "retry-after": String(rl.retryAfter) });
  const body = await readJsonBody(req, MCP_BODY_LIMIT);
  if (body === undefined) return rpcError(400, -32700, `Ungültiger JSON-Körper oder größer als ${MCP_BODY_LIMIT / 1024} KB.`);
  // JSON-RPC-Batches gibt es seit MCP 2025-06-18 nicht mehr; sie würden die Limits je Aufruf umgehen
  if (Array.isArray(body)) return rpcError(400, -32600, "Batches werden nicht unterstützt: eine JSON-RPC-Nachricht je Anfrage.");

  const server = createMcpServer({ principal: p });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(req, { parsedBody: body });
    return (await cappedResponse(res, MCP_RESPONSE_LIMIT)) ?? rpcError(500, -32000, `Antwort größer als ${MCP_RESPONSE_LIMIT / 1024 / 1024} MB.`);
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
