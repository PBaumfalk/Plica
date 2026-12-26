/**
 * OAuth 2.1 für KI-Assistenten (MCP unter /mcp): dynamische Registrierung
 * (RFC 7591, nur öffentliche Clients), Autorisierung mit Zustimmungsseite,
 * Token-Endpunkt mit PKCE S256 und Refresh-Rotation, Widerruf (RFC 7009).
 *
 * Ein Grant ist an Person, Workspace und Scopes gebunden. Die wirksamen
 * Rechte werden bei jedem Aufruf neu bestimmt: aktuelle Rolle im Workspace
 * ∩ Scopes. Codes und Tokens liegen nur als sha256 in der Datenbank.
 */
import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { audit } from "../audit";
import { can } from "../auth/rbac";
import { config } from "../config";
import { db, schema } from "../db";
import type { Role } from "../db/schema";
import { sha256 } from "../lib/crypto";

export const SCOPE_READ = "plica:read";
export const SCOPE_WRITE = "plica:write";
export const SCOPES_SUPPORTED = [SCOPE_READ, SCOPE_WRITE] as const;
export type McpScope = "read" | "write";

export const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** Registrierte Clients ohne Grant und ohne Nutzung werden nach 30 Tagen gelöscht. */
export const CLIENT_IDLE_MS = 30 * 86_400_000;
export const ACCESS_PREFIX = "plca_";
const REFRESH_PREFIX = "plcr_";
const CLIENT_PREFIX = "plcc_";
const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** Fehler im OAuth-Format: `{ error, error_description }`. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const appUrl = () => config().APP_URL;
export const mcpResource = () => `${appUrl()}/mcp`;
export const resourceMetadataUrl = () => `${appUrl()}/.well-known/oauth-protected-resource/mcp`;
const stripSlash = (s: string) => s.replace(/\/+$/, "");
const resourceAllowed = (r: string) => [mcpResource(), appUrl()].includes(stripSlash(r));

/** PKCE nur mit S256 (RFC 7636); `plain` wird abgelehnt. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier) || !CHALLENGE.test(challenge)) return false;
  const expected = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const given = Buffer.from(challenge);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Redirect-URIs: `https://…` oder `http://localhost|127.0.0.1:*`; ohne Fragment und ohne Zugangsdaten. */
export function redirectUriAllowed(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password || uri.includes("#")) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

/** Darf diese Rolle überhaupt etwas schreiben, das die MCP-Werkzeuge anbieten? */
export const roleCanWrite = (role: Role) => can(role, "submissions.update") || can(role, "forms.write");

/**
 * Angefragte Scopes → Menge. Ohne Angabe: Lesen und Schreiben. `offline_access`
 * wird akzeptiert und ignoriert (Refresh-Tokens gibt es immer). Schreiben schließt Lesen ein.
 */
export function parseScope(scope: string | undefined): Set<McpScope> | null {
  const parts = (scope ?? "").split(" ").filter((s) => s && s !== "offline_access");
  if (parts.some((s) => !(SCOPES_SUPPORTED as readonly string[]).includes(s))) return null;
  if (!parts.length || parts.includes(SCOPE_WRITE)) return new Set(["read", "write"]);
  return new Set(["read"]);
}

export const scopeString = (s: Set<McpScope>) => [s.has("read") && SCOPE_READ, s.has("write") && SCOPE_WRITE].filter(Boolean).join(" ");
export const scopeSet = (s: string): Set<McpScope> => new Set(s.split(" ").flatMap((x) => (x === SCOPE_READ ? ["read" as const] : x === SCOPE_WRITE ? ["write" as const] : [])));

export const hashToken = (t: string) => sha256(t);

export const AUTHORIZE_KEYS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;
export type AuthorizeParams = Partial<Record<(typeof AUTHORIZE_KEYS)[number], string>>;

export function pickAuthorizeParams(get: (k: string) => string | null | undefined): AuthorizeParams {
  const out: AuthorizeParams = {};
  for (const k of AUTHORIZE_KEYS) {
    const v = get(k);
    if (typeof v === "string" && v.length <= 2000) out[k] = v;
  }
  return out;
}

type ClientRow = typeof schema.oauthClients.$inferSelect;
export interface CheckedAuthorize {
  client: ClientRow;
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
  scopes: Set<McpScope>;
  resource: string | undefined;
}

/**
 * `fatal`: Client oder Redirect-URI stimmen nicht – nie weiterleiten.
 * `redirect`: Fehler, der an die geprüfte Redirect-URI zurückgehen darf (nur nach dem POST der Zustimmung).
 */
export type AuthorizeCheck = { ok: true; value: CheckedAuthorize } | { ok: false; fatal: true; message: string } | { ok: false; fatal: false; message: string; redirect: string };

function withParams(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

export async function getClient(id: string | undefined) {
  if (!id || !id.startsWith(CLIENT_PREFIX) || id.length > 100) return undefined;
  return db.query.oauthClients.findFirst({ where: eq(schema.oauthClients.id, id) });
}

export async function checkAuthorize(p: AuthorizeParams): Promise<AuthorizeCheck> {
  const client = await getClient(p.client_id);
  if (!client) return { ok: false, fatal: true, message: "Unbekannter Client. Bitte die Verbindung im Programm neu einrichten." };
  if (!p.redirect_uri || !client.redirectUris.includes(p.redirect_uri)) return { ok: false, fatal: true, message: "Die Rücksprungadresse ist für diesen Client nicht registriert." };
  const back = (error: string, description: string): AuthorizeCheck => ({
    ok: false,
    fatal: false,
    message: description,
    redirect: withParams(p.redirect_uri!, { error, error_description: description, state: p.state, iss: appUrl() }),
  });
  if (p.response_type !== "code") return back("unsupported_response_type", "Nur response_type=code wird unterstützt.");
  if (p.code_challenge_method !== "S256" || !p.code_challenge || !CHALLENGE.test(p.code_challenge)) return back("invalid_request", "PKCE mit S256 ist Pflicht.");
  const scopes = parseScope(p.scope);
  if (!scopes) return back("invalid_scope", `Erlaubt sind ${SCOPES_SUPPORTED.join(" und ")}.`);
  if (p.resource !== undefined && !resourceAllowed(p.resource)) return back("invalid_target", "Unbekannte Ressource.");
  return { ok: true, value: { client, redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, state: p.state, scopes, resource: p.resource } };
}

/** CSRF-Feld der Zustimmungsseite: HMAC mit dem Sitzungs-Token, gebunden an Client, Rücksprung, Challenge und Workspace. */
export function consentCsrf(sessionToken: string, c: Pick<CheckedAuthorize, "redirectUri" | "codeChallenge"> & { clientId: string; workspaceId: string }): string {
  return createHmac("sha256", sessionToken).update(`plica-oauth-consent\u0000${c.clientId}\u0000${c.redirectUri}\u0000${c.codeChallenge}\u0000${c.workspaceId}`).digest("base64url");
}

/** Scopes, die tatsächlich vergeben werden: angefragt ∩ was die Rolle erlaubt. */
export function grantableScopes(requested: Set<McpScope>, role: Role): Set<McpScope> {
  const out = new Set<McpScope>(["read"]);
  if (requested.has("write") && roleCanWrite(role)) out.add("write");
  return out;
}

export async function approve(c: CheckedAuthorize, userId: string, workspaceId: string, role: Role): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  const scope = scopeString(grantableScopes(c.scopes, role));
  await db.insert(schema.oauthCodes).values({
    codeHash: hashToken(code),
    clientId: c.client.id,
    userId,
    workspaceId,
    redirectUri: c.redirectUri,
    codeChallenge: c.codeChallenge,
    scope,
    resource: c.resource ? stripSlash(c.resource) : null,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return withParams(c.redirectUri, { code, state: c.state, iss: appUrl() });
}

export const denyRedirect = (c: CheckedAuthorize) => withParams(c.redirectUri, { error: "access_denied", error_description: "Die Person hat den Zugriff abgelehnt.", state: c.state, iss: appUrl() });

/* ---------------- Registrierung ---------------- */

export async function registerClient(input: Record<string, unknown>) {
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u): u is string => typeof u === "string" && u.length <= 500)) throw new OAuthError("invalid_redirect_uri", "redirect_uris: 1 bis 10 Adressen.");
  if (uris.some((u) => !redirectUriAllowed(u))) throw new OAuthError("invalid_redirect_uri", "Nur https:// oder http://localhost bzw. http://127.0.0.1 sind erlaubt, ohne Fragment und Zugangsdaten.");
  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none") throw new OAuthError("invalid_client_metadata", "Nur öffentliche Clients (token_endpoint_auth_method none).");
  if (input.grant_types !== undefined && (!Array.isArray(input.grant_types) || input.grant_types.some((g) => g !== "authorization_code" && g !== "refresh_token"))) throw new OAuthError("invalid_client_metadata", "grant_types: nur authorization_code und refresh_token.");
  if (input.response_types !== undefined && (!Array.isArray(input.response_types) || input.response_types.some((r) => r !== "code"))) throw new OAuthError("invalid_client_metadata", "response_types: nur code.");
  const raw = typeof input.client_name === "string" ? input.client_name : "";
  // Steuerzeichen raus; der Name erscheint auf der Zustimmungsseite (dort zusätzlich HTML-maskiert)
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 100) || "KI-Assistent";
  const id = `${CLIENT_PREFIX}${randomBytes(16).toString("base64url")}`;
  const [row] = await db.insert(schema.oauthClients).values({ id, name, redirectUris: [...new Set(uris)] }).returning();
  return {
    client_id: row.id,
    client_name: row.name,
    redirect_uris: row.redirectUris,
    token_endpoint_auth_method: "none" as const,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
  };
}

/* ---------------- Token-Endpunkt ---------------- */

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueTokens(grantId: string, scope: string): Promise<TokenResponse> {
  const access = ACCESS_PREFIX + randomBytes(32).toString("base64url");
  const refresh = REFRESH_PREFIX + randomBytes(32).toString("base64url");
  const t = Date.now();
  await db.insert(schema.oauthTokens).values([
    { tokenHash: hashToken(access), grantId, kind: "access", expiresAt: new Date(t + ACCESS_TTL_S * 1000) },
    { tokenHash: hashToken(refresh), grantId, kind: "refresh", expiresAt: new Date(t + REFRESH_TTL_MS) },
  ]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope };
}

/** Aktuelle Rolle der Person im Workspace – null, wenn gesperrt oder kein Mitglied mehr. */
async function currentRole(userId: string, workspaceId: string): Promise<Role | null> {
  const [m] = await db
    .select({ role: schema.memberships.role, disabled: schema.users.disabledAt })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.userId, userId), eq(schema.memberships.workspaceId, workspaceId)));
  return m && !m.disabled ? m.role : null;
}

/** Widerruf eines Grants samt aller Tokens. */
export async function revokeGrant(grantId: string, by: { userId: string | null; reason: string }) {
  const [g] = await db.update(schema.oauthGrants).set({ revokedAt: new Date() }).where(and(eq(schema.oauthGrants.id, grantId), isNull(schema.oauthGrants.revokedAt))).returning();
  await db.delete(schema.oauthTokens).where(eq(schema.oauthTokens.grantId, grantId));
  if (g) await audit({ workspaceId: g.workspaceId, userId: by.userId, action: "mcp.grant_revoked", targetType: "oauth_grant", targetId: g.id, meta: { grantId: g.id, client: g.clientName, reason: by.reason } });
  return !!g;
}

export async function exchangeCode(p: { code?: string; redirect_uri?: string; client_id?: string; code_verifier?: string; resource?: string }): Promise<TokenResponse> {
  if (!p.code || !p.redirect_uri || !p.client_id || !p.code_verifier) throw new OAuthError("invalid_request", "code, redirect_uri, client_id und code_verifier sind Pflicht.");
  const hash = hashToken(p.code);
  const code = await db.query.oauthCodes.findFirst({ where: eq(schema.oauthCodes.codeHash, hash) });
  if (!code) throw new OAuthError("invalid_grant", "Unbekannter Code.");
  if (code.usedAt) {
    // Zweites Einlösen: Der Code ist womöglich abgefangen worden – alles aus diesem Code widerrufen (RFC 6749, 4.1.2)
    if (code.grantId) await revokeGrant(code.grantId, { userId: null, reason: "code_replay" });
    throw new OAuthError("invalid_grant", "Code bereits eingelöst.");
  }
  // Ein Fehlversuch verbraucht den Code: kein Durchprobieren von Verifiern
  const used = await db.update(schema.oauthCodes).set({ usedAt: new Date() }).where(and(eq(schema.oauthCodes.codeHash, hash), isNull(schema.oauthCodes.usedAt))).returning({ h: schema.oauthCodes.codeHash });
  if (!used.length) throw new OAuthError("invalid_grant", "Code bereits eingelöst.");
  if (code.expiresAt.getTime() <= Date.now()) throw new OAuthError("invalid_grant", "Code abgelaufen.");
  if (code.clientId !== p.client_id || code.redirectUri !== p.redirect_uri) throw new OAuthError("invalid_grant", "Code gehört zu einem anderen Client.");
  if (!verifyPkce(p.code_verifier, code.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE-Prüfung fehlgeschlagen.");
  if (p.resource !== undefined && (!resourceAllowed(p.resource) || (code.resource && stripSlash(p.resource) !== code.resource))) throw new OAuthError("invalid_target", "Die Ressource passt nicht zur Autorisierung.");
  const role = await currentRole(code.userId, code.workspaceId);
  if (!role) throw new OAuthError("invalid_grant", "Kein Zugriff mehr auf den Workspace.");
  const client = await getClient(code.clientId);
  if (!client) throw new OAuthError("invalid_grant", "Client unbekannt.");
  // Rolle kann sich seit der Zustimmung geändert haben
  const scope = scopeString(grantableScopes(scopeSet(code.scope), role));
  const [grant] = await db
    .insert(schema.oauthGrants)
    .values({ clientId: client.id, clientName: client.name, userId: code.userId, workspaceId: code.workspaceId, scope, resource: code.resource ?? (p.resource ? stripSlash(p.resource) : null) })
    .returning();
  await db.update(schema.oauthCodes).set({ grantId: grant.id }).where(eq(schema.oauthCodes.codeHash, hash));
  await db.update(schema.oauthClients).set({ lastUsedAt: new Date() }).where(eq(schema.oauthClients.id, client.id));
  await audit({ workspaceId: grant.workspaceId, userId: grant.userId, action: "mcp.grant_created", targetType: "oauth_grant", targetId: grant.id, meta: { grantId: grant.id, client: grant.clientName, scope } });
  return issueTokens(grant.id, scope);
}

export async function refreshTokens(p: { refresh_token?: string; client_id?: string; resource?: string }): Promise<TokenResponse> {
  if (!p.refresh_token || !p.refresh_token.startsWith(REFRESH_PREFIX) || p.refresh_token.length > 200) throw new OAuthError(p.refresh_token ? "invalid_grant" : "invalid_request", p.refresh_token ? "Unbekanntes Refresh-Token." : "refresh_token ist Pflicht.");
  const hash = hashToken(p.refresh_token);
  const row = await db.query.oauthTokens.findFirst({ where: and(eq(schema.oauthTokens.tokenHash, hash), eq(schema.oauthTokens.kind, "refresh")) });
  if (!row) throw new OAuthError("invalid_grant", "Unbekanntes Refresh-Token.");
  const rotated = row.rotatedAt ? [] : await db.update(schema.oauthTokens).set({ rotatedAt: new Date() }).where(and(eq(schema.oauthTokens.tokenHash, hash), isNull(schema.oauthTokens.rotatedAt))).returning({ h: schema.oauthTokens.tokenHash });
  if (!rotated.length) {
    // Wiederverwendung eines rotierten Tokens: Diebstahl annehmen, Grant widerrufen
    await revokeGrant(row.grantId, { userId: null, reason: "refresh_reuse" });
    throw new OAuthError("invalid_grant", "Refresh-Token bereits benutzt.");
  }
  if (row.expiresAt.getTime() <= Date.now()) throw new OAuthError("invalid_grant", "Refresh-Token abgelaufen.");
  const grant = await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.id, row.grantId) });
  if (!grant || grant.revokedAt) throw new OAuthError("invalid_grant", "Zugang widerrufen.");
  if (p.client_id !== undefined && grant.clientId !== p.client_id) throw new OAuthError("invalid_grant", "Refresh-Token gehört zu einem anderen Client.");
  if (p.resource !== undefined && (!resourceAllowed(p.resource) || (grant.resource && stripSlash(p.resource) !== grant.resource))) throw new OAuthError("invalid_target", "Die Ressource passt nicht zum Zugang.");
  if (!(await currentRole(grant.userId, grant.workspaceId))) throw new OAuthError("invalid_grant", "Kein Zugriff mehr auf den Workspace.");
  await db.update(schema.oauthClients).set({ lastUsedAt: new Date() }).where(eq(schema.oauthClients.id, grant.clientId));
  return issueTokens(grant.id, grant.scope);
}

/** RFC 7009: Refresh-Token widerruft den ganzen Grant, Access-Token nur sich selbst. Unbekanntes ist kein Fehler. */
export async function revokeToken(token: string | undefined) {
  if (!token || token.length > 200) return;
  const hash = hashToken(token);
  const row = await db.query.oauthTokens.findFirst({ where: eq(schema.oauthTokens.tokenHash, hash) });
  if (!row) return;
  if (row.kind === "refresh") await revokeGrant(row.grantId, { userId: null, reason: "client_revoked" });
  else await db.delete(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, hash));
}

/* ---------------- Zugriff auf /mcp ---------------- */

export interface McpPrincipal {
  kind: "oauth" | "api_token";
  userId: string;
  workspaceId: string;
  role: Role;
  scopes: Set<McpScope>;
  /** Grant-ID (OAuth) bzw. Schlüssel-ID (plc_). */
  credentialId: string;
  clientName: string;
}

/** Access-Token → Principal. null bei unbekanntem, abgelaufenem oder widerrufenem Zugang sowie ohne Mitgliedschaft. */
export async function principalForAccessToken(token: string): Promise<McpPrincipal | null> {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 200) return null;
  const [row] = await db
    .select({ grant: schema.oauthGrants })
    .from(schema.oauthTokens)
    .innerJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.oauthTokens.grantId))
    .where(and(eq(schema.oauthTokens.tokenHash, hashToken(token)), eq(schema.oauthTokens.kind, "access"), gt(schema.oauthTokens.expiresAt, new Date()), isNull(schema.oauthGrants.revokedAt)));
  if (!row) return null;
  const g = row.grant;
  const role = await currentRole(g.userId, g.workspaceId);
  if (!role) return null;
  // lastUsedAt höchstens minütlich schreiben
  if (!g.lastUsedAt || Date.now() - g.lastUsedAt.getTime() > 60_000) await db.update(schema.oauthGrants).set({ lastUsedAt: new Date() }).where(eq(schema.oauthGrants.id, g.id));
  return { kind: "oauth", userId: g.userId, workspaceId: g.workspaceId, role, scopes: scopeSet(g.scope), credentialId: g.id, clientName: g.clientName };
}

/* ---------------- Aufräumen (Worker, täglich) ---------------- */

export async function oauthCleanup(now = new Date()) {
  const codes = (await db.delete(schema.oauthCodes).where(lt(schema.oauthCodes.expiresAt, now)).returning({ h: schema.oauthCodes.codeHash })).length;
  const tokens = (await db.delete(schema.oauthTokens).where(lt(schema.oauthTokens.expiresAt, now)).returning({ h: schema.oauthTokens.tokenHash })).length;
  const cutoff = new Date(now.getTime() - REFRESH_TTL_MS);
  // Grants ohne gültiges Token sind tot; widerrufene bleiben 30 Tage sichtbar
  const g = schema.oauthGrants;
  const grants = (
    await db
      .delete(g)
      .where(
        or(
          and(isNotNull(g.revokedAt), lt(g.revokedAt, cutoff)),
          and(isNull(g.revokedAt), sql`coalesce(${g.lastUsedAt}, ${g.createdAt}) < ${cutoff.toISOString()}`, notExists(db.select({ x: sql`1` }).from(schema.oauthTokens).where(eq(schema.oauthTokens.grantId, g.id)))),
        ),
      )
      .returning({ id: g.id })
  ).length;
  const c = schema.oauthClients;
  const idle = new Date(now.getTime() - CLIENT_IDLE_MS);
  const clients = (
    await db
      .delete(c)
      .where(and(lt(c.createdAt, idle), or(isNull(c.lastUsedAt), lt(c.lastUsedAt, idle)), notExists(db.select({ x: sql`1` }).from(g).where(eq(g.clientId, c.id)))))
      .returning({ id: c.id })
  ).length;
  return { codes, tokens, grants, clients };
}

/* ---------------- Verwaltung (Einstellungen) ---------------- */

export async function listGrants(opts: { workspaceId: string; userId?: string }) {
  const g = schema.oauthGrants;
  return db
    .select({ id: g.id, clientName: g.clientName, scope: g.scope, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt, revokedAt: g.revokedAt, userId: g.userId, userName: schema.users.name, workspaceName: schema.workspaces.name })
    .from(g)
    .innerJoin(schema.users, eq(schema.users.id, g.userId))
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, g.workspaceId))
    .where(and(eq(g.workspaceId, opts.workspaceId), opts.userId ? eq(g.userId, opts.userId) : undefined, isNull(g.revokedAt)))
    .orderBy(sql`${g.createdAt} desc`);
}

/** Grant im Workspace laden – nur eigene, außer `any` (tokens.manage). */
export async function findGrant(workspaceId: string, grantId: string, userId: string, any: boolean) {
  if (!/^[0-9a-f-]{36}$/.test(grantId)) return null;
  const g = await db.query.oauthGrants.findFirst({ where: and(eq(schema.oauthGrants.id, grantId), eq(schema.oauthGrants.workspaceId, workspaceId)) });
  if (!g || (!any && g.userId !== userId)) return null;
  return g;
}
