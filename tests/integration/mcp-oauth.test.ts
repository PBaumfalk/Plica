/**
 * MCP mit eigenem OAuth 2.1: Discovery, dynamische Registrierung, Zustimmung,
 * Token-Endpunkt (PKCE, Rotation, Wiederverwendung), Werkzeuge über den echten
 * MCP-Client und Rechte (Rolle ∩ Scope) – alles über die Route-Handler.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  process.env.MCP_ENABLED = "true";
  return { cookie: undefined as string | undefined };
});

// Nur für die Server Action „Verbindung widerrufen“: cookies() aus next/headers
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "plica_session" && state.cookie ? { name, value: state.cookie } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GET as protectedResource } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as protectedResourceMcp } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { GET as asMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as authorizeGet, POST as authorizePost } from "@/app/oauth/authorize/route";
import { POST as registerPost } from "@/app/oauth/register/route";
import { POST as revokePost } from "@/app/oauth/revoke/route";
import { POST as tokenPost } from "@/app/oauth/token/route";
import { DELETE as mcpDelete, GET as mcpGet, POST as mcpPost } from "@/app/mcp/route";
import { safeNextPath } from "@/lib/next-path";
import { changePassword, disableTotp } from "@/server/actions/auth";
import { revokeMcpGrantAction } from "@/server/actions/mcp";
import { revokeOtherSessionsAction } from "@/server/actions/settings";
import { hashPassword } from "@/server/auth/password";
import { TOKEN_PREFIX } from "@/server/api/tokens";
import { db, schema } from "@/server/db";
import { randomToken, sha256, shortId } from "@/server/lib/crypto";
import { MCP_TOOL_NAMES } from "@/server/mcp/tools";
import { cappedResponse } from "@/server/oauth/http";
import { cleanClientName, listGrants, oauthCleanup, parseScope, redirectUriAllowed } from "@/server/oauth/service";
import { putObject, storageKey } from "@/server/storage/s3";
import { submit } from "@/server/submissions/submit";
import { leaveWorkspace, removeMember } from "@/server/workspaces/team";
import { ctx, key, makeWorkspace, publishedForm, tokenFor } from "./helpers";

const APP = "http://localhost:4700";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

/* ---------------- Helfer ---------------- */

// Registrierung ist je IP eng begrenzt: jede Registrierung im Test kommt von einer eigenen Adresse
let ipCounter = 0;
const testIp = () => `198.51.100.${++ipCounter}`;

async function newSession(userId: string, workspaceId: string, mfaPending = false) {
  const token = randomToken();
  await db.insert(schema.sessions).values({ id: sha256(token), userId, workspaceId, mfaPending, expiresAt: new Date(Date.now() + 3600_000) });
  return token;
}

async function register(body: Record<string, unknown> = { redirect_uris: [CALLBACK], client_name: "Claude" }) {
  return registerPost(new Request(`${APP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": testIp() }, body: JSON.stringify(body) }));
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`${APP}/oauth/authorize`);
  const p = { response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", scope: "plica:read plica:write offline_access", resource: `${APP}/mcp`, ...extra };
  for (const [k, v] of Object.entries(p)) if (v !== "") u.searchParams.set(k, v);
  return u.href;
}

const getAuthorize = (url: string, session?: string) => authorizeGet(new Request(url, { headers: { "x-forwarded-for": testIp(), ...(session ? { cookie: `plica_session=${session}` } : {}) } }));

function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unesc = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) out[unesc(m[1])] = unesc(m[2]);
  return out;
}

const postAuthorize = (fields: Record<string, string>, session: string, origin = APP) =>
  authorizePost(new Request(`${APP}/oauth/authorize`, { method: "POST", headers: { cookie: `plica_session=${session}`, origin, "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": testIp() }, body: new URLSearchParams(fields).toString() }));

const token = (params: Record<string, string>) => tokenPost(new Request(`${APP}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": testIp() }, body: new URLSearchParams(params).toString() }));

/** Vollständiger Ablauf bis zum Code. */
async function obtainCode(userId: string, workspaceId: string, extra: Record<string, string> = {}) {
  const reg = await (await register()).json();
  const { verifier, challenge } = pkce();
  const session = await newSession(userId, workspaceId);
  const page = await getAuthorize(authorizeUrl(reg.client_id, challenge, extra), session);
  const html = await page.text();
  expect(page.status, html).toBe(200);
  const res = await postAuthorize({ ...hiddenFields(html), decision: "allow" }, session);
  expect(res.status).toBe(303);
  const loc = new URL(res.headers.get("location")!);
  return { clientId: reg.client_id as string, verifier, code: loc.searchParams.get("code")!, location: loc, session, html, page };
}

async function obtainTokens(userId: string, workspaceId: string, extra: Record<string, string> = {}) {
  const c = await obtainCode(userId, workspaceId, extra);
  const res = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier, resource: `${APP}/mcp` });
  expect(res.status).toBe(200);
  return { ...c, tokens: (await res.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number; token_type: string } };
}

const mcpFetch = async (url: string | URL, init?: RequestInit) => mcpPost(new Request(url, init));

async function connect(bearer: string) {
  const client = new Client({ name: "vitest", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${APP}/mcp`), { fetch: mcpFetch, requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  return client;
}

// Jede Anfrage von einer eigenen Adresse: Fehlversuche ohne gültiges Token zählen je IP
const rawMcp = (bearer: string | null, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }, ip = testIp()) =>
  mcpPost(new Request(`${APP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": ip, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body) }));

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const json = (r: ToolResult) => JSON.parse((r.content as { type: string; text: string }[])[0].text);

async function submission(workspaceId: string, userId: string) {
  const form = await publishedForm(workspaceId, userId);
  const r = await submit(form.slug, { answers: { name: "Erika Muster", email: "erika@example.de" }, ...tokenFor(form.id), clientKey: key() }, ctx);
  if (!r.ok) throw new Error("submit");
  return { form, submissionId: r.submissionId };
}

beforeEach(() => {
  state.cookie = undefined;
});

/* ---------------- Tests ---------------- */

describe("Bausteine", () => {
  it("Scopes: offline_access wird ignoriert, ohne Angabe Lesen und Schreiben, Unbekanntes abgelehnt", () => {
    expect([...parseScope(undefined)!]).toEqual(["read", "write"]);
    expect([...parseScope("plica:read offline_access")!]).toEqual(["read"]);
    expect([...parseScope("offline_access")!]).toEqual(["read", "write"]);
    expect(parseScope("plica:admin")).toBeNull();
  });
  it("Redirect-URIs: https und Loopback, nichts anderes", () => {
    expect(redirectUriAllowed(CALLBACK)).toBe(true);
    expect(redirectUriAllowed("http://127.0.0.1:33418/callback")).toBe(true);
    expect(redirectUriAllowed("http://evil.example/cb")).toBe(false);
    expect(redirectUriAllowed("https://a.example/cb#frag")).toBe(false);
    expect(redirectUriAllowed("https://user:pw@a.example/cb")).toBe(false);
    expect(redirectUriAllowed("javascript:alert(1)")).toBe(false);
  });
  it("Rücksprung nach der Anmeldung erlaubt lange /oauth/authorize-Adressen, aber nichts Fremdes", () => {
    const long = `/oauth/authorize?client_id=plcc_x&state=${"a".repeat(1200)}`;
    expect(safeNextPath(long)).toBe(long);
    expect(safeNextPath(`/formulare?x=${"a".repeat(600)}`)).toBe("/");
    expect(safeNextPath("//evil.example/oauth/authorize?x")).toBe("/");
    expect(safeNextPath("/oauth/authorize?\\evil")).toBe("/");
    expect(safeNextPath("/oauth/../einstellungen")).toBe("/");
  });
});

describe("Discovery", () => {
  it("liefert die Metadaten der Ressource und des Autorisierungsservers", async () => {
    for (const r of [protectedResource(), protectedResourceMcp()]) {
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.json()).toMatchObject({ resource: `${APP}/mcp`, authorization_servers: [APP], bearer_methods_supported: ["header"], scopes_supported: ["plica:read", "plica:write"] });
    }
    const as = await asMetadata().json();
    expect(as).toMatchObject({
      issuer: APP,
      authorization_endpoint: `${APP}/oauth/authorize`,
      token_endpoint: `${APP}/oauth/token`,
      registration_endpoint: `${APP}/oauth/register`,
      revocation_endpoint: `${APP}/oauth/revoke`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("/mcp ohne Token: 401 mit Verweis auf die Metadaten", async () => {
    const r = await rawMcp(null);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await rawMcp("plca_unbekannt");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await mcpGet()).status).toBe(405);
    expect((await mcpDelete()).status).toBe(405);
  });
});

describe("Registrierung", () => {
  it("nimmt Claude an und lehnt unsichere Rücksprungadressen ab", async () => {
    const ok = await register();
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body).toMatchObject({ client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" });
    expect(body.client_id).toMatch(/^plcc_/);
    for (const uri of ["http://evil.example/cb", "https://a.example/cb#x", "javascript:alert(1)"]) {
      const r = await register({ redirect_uris: [uri] });
      expect(r.status, uri).toBe(400);
      expect((await r.json()).error).toBe("invalid_redirect_uri");
    }
    expect((await register({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" })).status).toBe(400);
  });
});

describe("Autorisierung und Token", () => {
  it("vollständiger Ablauf: Zustimmung, Code, Token, Werkzeuge, Status setzen mit Protokoll", async () => {
    const { workspace, user } = await makeWorkspace("MCP Inhaber", "owner");
    const { form, submissionId } = await submission(workspace.id, user.id);
    const c = await obtainTokens(user.id, workspace.id);

    // Zustimmungsseite: ohne Skript, CSP erlaubt das Weiterleiten zum Client
    expect(c.html).not.toMatch(/<script/i);
    expect(c.html).toContain("MCP Inhaber");
    expect(c.html).toContain("lesend und schreibend");
    const csp = c.page.headers.get("content-security-policy")!;
    expect(csp).toContain("form-action 'self' https://claude.ai");
    expect(csp).not.toContain("sandbox");
    expect(c.location.origin + c.location.pathname).toBe(CALLBACK);
    expect(c.location.searchParams.get("state")).toBe("st-123");
    expect(c.location.searchParams.get("iss")).toBe(APP);

    expect(c.tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "plica:read plica:write" });
    expect(c.tokens.access_token).toMatch(/^plca_/);
    const grant = await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.userId, user.id) });
    expect(grant).toMatchObject({ workspaceId: workspace.id, clientName: "Claude", resource: `${APP}/mcp` });
    // Nur Hashes in der Datenbank
    const stored = await db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.grantId, grant!.id));
    expect(stored.map((t) => t.tokenHash)).toContain(sha256(c.tokens.access_token));
    expect(JSON.stringify(stored)).not.toContain(c.tokens.access_token);

    const client = await connect(c.tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const t of tools) {
      // Nur der Statuswechsel wirkt nach außen (Automationen mit E-Mail und Webhook)
      expect(t.annotations?.openWorldHint, t.name).toBe(t.name === "einsendung_status_setzen");
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
    }
    expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort()).toEqual(["datei_herunterladen", "einsendung_lesen", "einsendungen_auflisten", "einsendungen_statistik", "formular_lesen", "formulare_auflisten"]);

    const forms = json(await client.callTool({ name: "formulare_auflisten", arguments: {} }));
    expect(forms.formulare).toEqual([expect.objectContaining({ id: form.id, einsendungen: 1, neu: 1 })]);
    const list = json(await client.callTool({ name: "einsendungen_auflisten", arguments: { formular_id: form.id } }));
    expect(list.einsendungen[0]).toMatchObject({ id: submissionId, status: "new", kurz: { Name: "Erika Muster" } });
    const one = json(await client.callTool({ name: "einsendung_lesen", arguments: { einsendung_id: submissionId } }));
    expect(one.antworten).toEqual(expect.arrayContaining([expect.objectContaining({ schluessel: "name", beschriftung: "Name", text: "Erika Muster" })]));
    expect(one.url).toBe(`${APP}/formulare/${form.id}/antworten/${submissionId}`);

    const set = await client.callTool({ name: "einsendung_status_setzen", arguments: { einsendung_ids: [submissionId], status: "done" } });
    expect(set.isError).toBeFalsy();
    expect(json(set)).toMatchObject({ geaendert: 1 });
    expect((await db.query.submissions.findFirst({ where: eq(schema.submissions.id, submissionId) }))!.status).toBe("done");
    const ev = await db.query.submissionEvents.findFirst({ where: and(eq(schema.submissionEvents.submissionId, submissionId), eq(schema.submissionEvents.type, "status_changed")) });
    expect(ev?.data).toMatchObject({ to: "done", source: "mcp" });
    const [row] = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.workspaceId, workspace.id), eq(schema.auditLog.action, "mcp.submission_updated")));
    expect(row.userId).toBe(user.id);
    expect(row.meta).toMatchObject({ grantId: grant!.id, client: "Claude", status: "done" });
    expect(await db.query.auditLog.findFirst({ where: and(eq(schema.auditLog.workspaceId, workspace.id), eq(schema.auditLog.action, "mcp.grant_created")) })).toBeTruthy();

    // Entwurf anlegen aus Beschreibung und ändern mit Revision
    const created = json(await client.callTool({ name: "formular_entwurf_anlegen", arguments: { beschreibung: "Anmeldung mit Name, E-Mail und Datenschutz" } }));
    expect(created.revision).toBe(1);
    const read = json(await client.callTool({ name: "formular_lesen", arguments: { formular_id: created.id, entwurf: true } }));
    const changed = json(await client.callTool({ name: "formular_entwurf_aendern", arguments: { formular_id: created.id, revision: read.entwurfRevision, definition: { ...read.entwurf, title: "Anmeldung Sommerfest" } } }));
    expect(changed.revision).toBe(2);
    const stale = await client.callTool({ name: "formular_entwurf_aendern", arguments: { formular_id: created.id, revision: 1, definition: read.entwurf } });
    expect(stale.isError).toBe(true);
    expect(json(stale).error).toBe("conflict");
    await client.close();
  });

  it("Refresh-Rotation; Wiederholung binnen 30 s liefert dasselbe Paar, spätere Wiederverwendung widerruft", async () => {
    const { workspace, user } = await makeWorkspace("MCP Refresh");
    const c = await obtainTokens(user.id, workspace.id);
    const r1 = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    expect(r1.status).toBe(200);
    const t2 = await r1.json();
    expect(t2.refresh_token).not.toBe(c.tokens.refresh_token);
    expect((await rawMcp(t2.access_token)).status).toBe(200);
    // Antwort ging verloren: derselbe Aufruf noch einmal → dasselbe Nachfolgepaar, kein Widerruf
    const retry = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ access_token: t2.access_token, refresh_token: t2.refresh_token });
    // Nachfolger ist benutzt: jetzt ist das alte Token verbrannt
    const t3 = await (await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: c.clientId })).json();
    const reuse = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    expect(reuse.status).toBe(400);
    expect((await reuse.json()).error).toBe("invalid_grant");
    expect((await rawMcp(t3.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t3.refresh_token, client_id: c.clientId })).status).toBe(400);
    const g = await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.userId, user.id) });
    expect(g?.revokedAt).toBeTruthy();
    expect(await db.query.auditLog.findFirst({ where: and(eq(schema.auditLog.action, "mcp.grant_revoked"), eq(schema.auditLog.targetId, g!.id)) })).toMatchObject({ meta: expect.objectContaining({ reason: "refresh_reuse" }) });
  });

  it("Refresh: nach 30 s widerruft die Wiederverwendung; Nachfolgepaar liegt nur verschlüsselt und kurz", async () => {
    const { workspace, user } = await makeWorkspace("MCP Refresh spät");
    const c = await obtainTokens(user.id, workspace.id);
    const t2 = await (await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).json();
    const [old] = await db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, sha256(c.tokens.refresh_token)));
    expect(old.successor).toBeTruthy();
    expect(old.successor).not.toContain(t2.refresh_token);
    expect(old.successor).not.toContain(t2.access_token);
    await db.update(schema.oauthTokens).set({ rotatedAt: new Date(Date.now() - 31_000) }).where(eq(schema.oauthTokens.tokenHash, sha256(c.tokens.refresh_token)));
    // Bereinigung entfernt alte Nachfolgepaare
    await oauthCleanup();
    expect((await db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, sha256(c.tokens.refresh_token))))[0].successor).toBeNull();
    expect((await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).status).toBe(400);
    expect((await rawMcp(t2.access_token)).status).toBe(401);
  });

  it("Refresh: client_id ist Pflicht und muss passen; gleichzeitige Anfragen bekommen dasselbe Paar", async () => {
    const { workspace, user } = await makeWorkspace("MCP Refresh Client");
    const c = await obtainTokens(user.id, workspace.id);
    const missing = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe("invalid_request");
    const other = (await (await register()).json()).client_id;
    const wrong = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: other });
    expect((await wrong.json()).error).toBe("invalid_grant");
    // Fehlversuche verbrauchen das Token nicht
    const [a, b] = await Promise.all([
      token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId }),
      token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [ja, jb] = [await a.json(), await b.json()];
    expect(ja.refresh_token).toBe(jb.refresh_token);
    expect((await rawMcp(ja.access_token)).status).toBe(200);
  });

  it("zweites Einlösen eines Codes widerruft den Zugang", async () => {
    const { workspace, user } = await makeWorkspace("MCP Replay");
    const c = await obtainTokens(user.id, workspace.id);
    const again = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier });
    expect(again.status).toBe(400);
    expect((await rawMcp(c.tokens.access_token)).status).toBe(401);
  });

  it("falscher PKCE-Verifier verbraucht den Code; Ressource muss passen", async () => {
    const { workspace, user } = await makeWorkspace("MCP PKCE");
    const c = await obtainCode(user.id, workspace.id);
    const wrong = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: pkce().verifier });
    expect((await wrong.json()).error).toBe("invalid_grant");
    const right = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier });
    expect(right.status).toBe(400);

    const d = await obtainCode(user.id, workspace.id);
    const target = await token({ grant_type: "authorization_code", code: d.code, redirect_uri: CALLBACK, client_id: d.clientId, code_verifier: d.verifier, resource: "https://anderer.example/mcp" });
    expect((await target.json()).error).toBe("invalid_target");
  });

  it("Ablehnen leitet mit access_denied zurück", async () => {
    const { workspace, user } = await makeWorkspace("MCP Deny");
    const reg = await (await register()).json();
    const session = await newSession(user.id, workspace.id);
    const html = await (await getAuthorize(authorizeUrl(reg.client_id, pkce().challenge), session)).text();
    const res = await postAuthorize({ ...hiddenFields(html), decision: "deny" }, session);
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("st-123");
    expect(await db.query.oauthCodes.findFirst({ where: eq(schema.oauthCodes.userId, user.id) })).toBeUndefined();
  });

  it("CSRF: falsches Feld, fremder Origin oder andere Sitzung → 403", async () => {
    const { workspace, user } = await makeWorkspace("MCP CSRF");
    const reg = await (await register()).json();
    const session = await newSession(user.id, workspace.id);
    const fields = hiddenFields(await (await getAuthorize(authorizeUrl(reg.client_id, pkce().challenge), session)).text());
    expect((await postAuthorize({ ...fields, csrf: "falsch", decision: "allow" }, session)).status).toBe(403);
    expect((await postAuthorize({ ...fields, decision: "allow" }, session, "https://evil.example")).status).toBe(403);
    const other = await newSession(user.id, workspace.id);
    expect((await postAuthorize({ ...fields, decision: "allow" }, other)).status).toBe(403);
    expect(await db.query.oauthCodes.findFirst({ where: eq(schema.oauthCodes.userId, user.id) })).toBeUndefined();
  });

  it("GET leitet Fehler nie weiter", async () => {
    const { workspace, user } = await makeWorkspace("MCP Fehler");
    const reg = await (await register()).json();
    const session = await newSession(user.id, workspace.id);
    const { challenge } = pkce();
    const cases = [
      authorizeUrl("plcc_unbekannt", challenge),
      authorizeUrl(reg.client_id, challenge, { redirect_uri: "https://evil.example/cb" }),
      authorizeUrl(reg.client_id, challenge, { response_type: "token" }),
      authorizeUrl(reg.client_id, "", { code_challenge_method: "" }),
      authorizeUrl(reg.client_id, challenge, { code_challenge_method: "plain" }),
      authorizeUrl(reg.client_id, challenge, { scope: "plica:admin" }),
      authorizeUrl(reg.client_id, challenge, { resource: "https://anderer.example/mcp" }),
    ];
    for (const url of cases) {
      for (const s of [session, undefined]) {
        const r = await getAuthorize(url, s);
        expect(r.status, url).toBe(400);
        expect(r.headers.get("location"), url).toBeNull();
        expect(r.headers.get("content-type")).toContain("text/html");
      }
    }
  });

  it("ohne Anmeldung: zur Anmeldeseite mit Rücksprung", async () => {
    const reg = await (await register()).json();
    const url = authorizeUrl(reg.client_id, pkce().challenge);
    const r = await getAuthorize(url);
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location")!);
    expect(loc.pathname).toBe("/login");
    const next = loc.searchParams.get("next")!;
    expect(next).toBe(`/oauth/authorize${new URL(url).search}`);
    expect(safeNextPath(next)).toBe(next);
    // zweiter Faktor ausstehend: zur Code-Eingabe, ebenfalls mit Rücksprung
    const { workspace, user } = await makeWorkspace("MCP MFA");
    const pending = await newSession(user.id, workspace.id, true);
    const m = new URL((await getAuthorize(url, pending)).headers.get("location")!);
    expect(m.pathname).toBe("/login/zwei-faktor");
    expect(m.searchParams.get("next")).toBe(next);
  });
});

describe("Rechte", () => {
  it("Leser bekommt nur Lesezugriff, Schreibwerkzeuge werden abgewiesen", async () => {
    const { workspace, user } = await makeWorkspace("MCP Leser", "viewer");
    const c = await obtainTokens(user.id, workspace.id);
    expect(c.html).toContain("nur lesend");
    expect(c.html).toContain("erlaubt keine Änderungen");
    expect(c.tokens.scope).toBe("plica:read");
    const client = await connect(c.tokens.access_token);
    expect((await client.callTool({ name: "formulare_auflisten", arguments: {} })).isError).toBeFalsy();
    const w = await client.callTool({ name: "notiz_hinzufuegen", arguments: { einsendung_id: "00000000-0000-4000-8000-000000000000", text: "x" } });
    expect(w.isError).toBe(true);
    expect(json(w).error).toBe("insufficient_scope");
    await client.close();
  });

  it("Rolle wird bei jedem Aufruf geprüft: herabgestuft → forbidden", async () => {
    const { workspace, user } = await makeWorkspace("MCP Herabgestuft", "editor");
    const c = await obtainTokens(user.id, workspace.id);
    await db.update(schema.memberships).set({ role: "viewer" }).where(eq(schema.memberships.userId, user.id));
    const client = await connect(c.tokens.access_token);
    const r = await client.callTool({ name: "einsendung_status_setzen", arguments: { einsendung_ids: ["00000000-0000-4000-8000-000000000000"], status: "done" } });
    expect(json(r).error).toBe("forbidden");
    await client.close();
  });

  it("gesperrtes Konto oder entfernte Mitgliedschaft → 401", async () => {
    const a = await makeWorkspace("MCP Gesperrt");
    const ta = await obtainTokens(a.user.id, a.workspace.id);
    expect((await rawMcp(ta.tokens.access_token)).status).toBe(200);
    await db.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, a.user.id));
    expect((await rawMcp(ta.tokens.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: ta.tokens.refresh_token })).status).toBe(400);

    const b = await makeWorkspace("MCP Entfernt");
    const tb = await obtainTokens(b.user.id, b.workspace.id);
    await db.delete(schema.memberships).where(eq(schema.memberships.userId, b.user.id));
    expect((await rawMcp(tb.tokens.access_token)).status).toBe(401);
  });

  it("Widerruf in den Einstellungen → 401; fremde Verbindungen nur mit tokens.manage", async () => {
    const { workspace, user } = await makeWorkspace("MCP Widerruf", "owner");
    const [member] = await db.insert(schema.users).values({ email: `${randomToken(6).toLowerCase()}@test.plica`, name: "Rita Reviewer", passwordHash: "x" }).returning();
    await db.insert(schema.memberships).values({ workspaceId: workspace.id, userId: member.id, role: "reviewer" });
    const own = await obtainTokens(user.id, workspace.id);
    const theirs = await obtainTokens(member.id, workspace.id);
    const ownGrant = (await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.userId, user.id) }))!;

    // Prüferin darf die Verbindung des Inhabers nicht trennen
    state.cookie = theirs.session;
    expect((await revokeMcpGrantAction(ownGrant.id)).ok).toBe(false);
    expect((await rawMcp(own.tokens.access_token)).status).toBe(200);

    // Inhaber trennt die eigene
    state.cookie = own.session;
    expect(await revokeMcpGrantAction(ownGrant.id)).toEqual({ ok: true, data: null });
    expect((await rawMcp(own.tokens.access_token)).status).toBe(401);
    const [a] = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.workspaceId, workspace.id), eq(schema.auditLog.action, "mcp.grant_revoked"))).orderBy(desc(schema.auditLog.id));
    expect(a.meta).toMatchObject({ grantId: ownGrant.id, reason: "user" });
    expect(a.userId).toBe(user.id);
  });

  it("RFC 7009: Widerruf über das Refresh-Token trennt den Zugang", async () => {
    const { workspace, user } = await makeWorkspace("MCP Revoke");
    const c = await obtainTokens(user.id, workspace.id);
    const r = await revokePost(new Request(`${APP}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: c.tokens.refresh_token }).toString() }));
    expect(r.status).toBe(200);
    expect((await rawMcp(c.tokens.access_token)).status).toBe(401);
  });

  it("API-Schlüssel (plc_) funktionieren mit ihrem Scope", async () => {
    const { workspace, user } = await makeWorkspace("MCP API-Schlüssel", "editor");
    const { submissionId } = await submission(workspace.id, user.id);
    const mk = async (scope: "read" | "write") => {
      const t = `${TOKEN_PREFIX}${randomToken(24)}`;
      await db.insert(schema.apiTokens).values({ workspaceId: workspace.id, userId: user.id, name: `Test ${scope}`, tokenHash: sha256(t), prefix: t.slice(0, 12), scope });
      return t;
    };
    const read = await connect(await mk("read"));
    expect((await read.callTool({ name: "einsendung_lesen", arguments: { einsendung_id: submissionId } })).isError).toBeFalsy();
    expect(json(await read.callTool({ name: "notiz_hinzufuegen", arguments: { einsendung_id: submissionId, text: "Rückruf" } })).error).toBe("insufficient_scope");
    await read.close();
    const write = await connect(await mk("write"));
    expect((await write.callTool({ name: "notiz_hinzufuegen", arguments: { einsendung_id: submissionId, text: "Rückruf vereinbart" } })).isError).toBeFalsy();
    await write.close();
    const note = await db.query.submissionNotes.findFirst({ where: eq(schema.submissionNotes.submissionId, submissionId) });
    expect(note?.body).toBe("Rückruf vereinbart");
    const a = await db.query.auditLog.findFirst({ where: and(eq(schema.auditLog.workspaceId, workspace.id), eq(schema.auditLog.action, "mcp.note_added")) });
    expect(a?.meta).toMatchObject({ client: "API-Schlüssel Test write" });
    expect(JSON.stringify(a?.meta)).not.toContain("Rückruf");
  });
});

describe("Dateien", () => {
  it("Quarantäne wird abgewiesen, geprüfte Dateien kommen als eingebettete Ressource", async () => {
    const { workspace, user } = await makeWorkspace("MCP Dateien");
    const { form, submissionId } = await submission(workspace.id, user.id);
    const add = async (status: "unscanned" | "clean" | "infected") => {
      const id = shortId(24);
      const sk = storageKey(workspace.id, id);
      await putObject(sk, Buffer.from("%PDF-1.4 test"), "application/pdf");
      await db.insert(schema.files).values({ id, workspaceId: workspace.id, formId: form.id, submissionId, kind: "upload", name: "nachweis.pdf", mime: "application/pdf", size: 13, sha256: "x", storageKey: sk, status });
      return id;
    };
    const quarantined = await add("unscanned");
    const infected = await add("infected");
    const clean = await add("clean");
    const c = await obtainTokens(user.id, workspace.id);
    const client = await connect(c.tokens.access_token);
    const files = json(await client.callTool({ name: "einsendung_lesen", arguments: { einsendung_id: submissionId } })).dateien;
    expect(files.find((f: { id: string }) => f.id === quarantined)).toMatchObject({ pruefung: "unscanned", herunterladbar: false });
    expect(json(await client.callTool({ name: "datei_herunterladen", arguments: { datei_id: quarantined } })).error).toBe("file_quarantined");
    expect(json(await client.callTool({ name: "datei_herunterladen", arguments: { datei_id: infected } })).error).toBe("file_infected");
    const ok = await client.callTool({ name: "datei_herunterladen", arguments: { datei_id: clean } });
    expect(ok.isError).toBeFalsy();
    const res = (ok.content as { type: string; resource?: { blob: string; mimeType: string } }[]).find((x) => x.type === "resource")!;
    expect(res.resource!.mimeType).toBe("application/pdf");
    expect(Buffer.from(res.resource!.blob, "base64").toString()).toBe("%PDF-1.4 test");
    await client.close();
  });
});

describe("Aufräumen", () => {
  it("entfernt abgelaufene Codes und Tokens", async () => {
    const { workspace, user } = await makeWorkspace("MCP Aufräumen");
    const c = await obtainCode(user.id, workspace.id);
    const later = new Date(Date.now() + 40 * 86_400_000);
    const r = await oauthCleanup(later);
    expect(r.codes).toBeGreaterThanOrEqual(1);
    expect(await db.query.oauthCodes.findFirst({ where: eq(schema.oauthCodes.clientId, c.clientId) })).toBeUndefined();
  });
});

/* ---------------- Härtung ---------------- */

async function grantRevoked(userId: string, workspaceId: string) {
  const g = await db.query.oauthGrants.findFirst({ where: and(eq(schema.oauthGrants.userId, userId), eq(schema.oauthGrants.workspaceId, workspaceId)), orderBy: desc(schema.oauthGrants.createdAt) });
  return !!g?.revokedAt;
}

describe("Widerruf bei Konto-Ereignissen", () => {
  it("Passwortwechsel widerruft alle Zugänge der Person", async () => {
    const { workspace, user } = await makeWorkspace("MCP Passwort");
    await db.update(schema.users).set({ passwordHash: await hashPassword("altes-Passwort-123") }).where(eq(schema.users.id, user.id));
    const c = await obtainTokens(user.id, workspace.id);
    state.cookie = c.session;
    const r = await changePassword("altes-Passwort-123", "neues-Passwort-456!");
    expect(r.ok).toBe(true);
    expect((await rawMcp(c.tokens.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).status).toBe(400);
    expect(await grantRevoked(user.id, workspace.id)).toBe(true);
  });

  it("zweiten Faktor abschalten und „Andere Sitzungen beenden“ widerrufen ebenfalls", async () => {
    const { workspace, user } = await makeWorkspace("MCP MFA");
    await db.update(schema.users).set({ passwordHash: await hashPassword("Passwort-MFA-123") }).where(eq(schema.users.id, user.id));
    const a = await obtainTokens(user.id, workspace.id);
    state.cookie = a.session;
    expect((await disableTotp("Passwort-MFA-123")).ok).toBe(true);
    expect((await rawMcp(a.tokens.access_token)).status).toBe(401);

    const b = await obtainTokens(user.id, workspace.id);
    state.cookie = b.session;
    expect((await revokeOtherSessionsAction()).ok).toBe(true);
    expect((await rawMcp(b.tokens.access_token)).status).toBe(401);
  });

  it("Entfernen aus dem Workspace widerruft nur dort; Wiedereinladung belebt keinen alten Zugang", async () => {
    const { workspace, user: owner } = await makeWorkspace("MCP Team");
    const { workspace: other, user } = await makeWorkspace("MCP Team anderswo", "editor");
    await db.insert(schema.memberships).values({ workspaceId: workspace.id, userId: user.id, role: "editor" });
    const here = await obtainTokens(user.id, workspace.id);
    const there = await obtainTokens(user.id, other.id);
    // Unbenutzter Code verfällt mit
    const pending = await obtainCode(user.id, workspace.id);

    await removeMember({ userId: owner.id, workspaceId: workspace.id, role: "owner" }, user.id);
    expect((await rawMcp(here.tokens.access_token)).status).toBe(401);
    expect((await rawMcp(there.tokens.access_token)).status).toBe(200);
    const redeem = await token({ grant_type: "authorization_code", code: pending.code, redirect_uri: CALLBACK, client_id: pending.clientId, code_verifier: pending.verifier });
    expect(redeem.status).toBe(400);
    const audit = await db.query.auditLog.findFirst({ where: and(eq(schema.auditLog.action, "mcp.grant_revoked"), eq(schema.auditLog.workspaceId, workspace.id)) });
    expect(audit).toMatchObject({ userId: owner.id, meta: expect.objectContaining({ reason: "member_removed" }) });

    // Selbst verlassen
    await leaveWorkspace({ userId: user.id, workspaceId: other.id, role: "editor" });
    expect((await rawMcp(there.tokens.access_token)).status).toBe(401);
  });

  it("Mitgliedschaft jünger als der Grant: Zugang tot und nicht mehr in der Admin-Liste", async () => {
    const { workspace, user: owner } = await makeWorkspace("MCP Neu eingeladen");
    const { user } = await makeWorkspace("MCP Ehemalig", "editor");
    await db.insert(schema.memberships).values({ workspaceId: workspace.id, userId: user.id, role: "editor" });
    const c = await obtainTokens(user.id, workspace.id);
    expect((await listGrants({ workspaceId: workspace.id })).map((g) => g.userId)).toContain(user.id);
    // Mitgliedschaft am Dienst vorbei entfernt und neu angelegt (wie eine Wiedereinladung)
    await db.delete(schema.memberships).where(and(eq(schema.memberships.workspaceId, workspace.id), eq(schema.memberships.userId, user.id)));
    expect((await listGrants({ workspaceId: workspace.id })).map((g) => g.userId)).not.toContain(user.id);
    await new Promise((r) => setTimeout(r, 5));
    await db.insert(schema.memberships).values({ workspaceId: workspace.id, userId: user.id, role: "editor" });
    expect((await rawMcp(c.tokens.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).status).toBe(400);
    expect((await listGrants({ workspaceId: workspace.id })).map((g) => g.userId)).not.toContain(user.id);
    expect(owner.id).toBeTruthy();
  });
});

describe("Härtung /mcp", () => {
  it("prüft das Token vor dem Körper; ungültige Tokens zählen je IP, nicht je Token", async () => {
    const huge = "x".repeat(600 * 1024);
    const r = await rawMcp(`plca_${randomToken()}`, huge);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
    const ip = "203.0.113.77";
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await rawMcp(`plca_${randomToken()}`, undefined, ip)).status);
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses[30]).toBe(429);
    // Gültige Tokens von dieser Adresse (geteilte Egress-IPs eines Assistenten) kommen durch,
    // Anfragen ohne Token bekommen weiter 401 mit dem Hinweis auf die Anmeldung
    const { workspace, user } = await makeWorkspace("MCP IP");
    const c = await obtainTokens(user.id, workspace.id);
    expect((await rawMcp(c.tokens.access_token, undefined, ip)).status).toBe(200);
    expect((await rawMcp(null, undefined, ip)).status).toBe(401);
    expect((await rawMcp("kaputt", undefined, ip)).status).toBe(429);
  });

  it("Körper über 512 KB wird abgewiesen, auch ohne Content-Length", async () => {
    const { workspace, user } = await makeWorkspace("MCP Körper");
    const c = await obtainTokens(user.id, workspace.id);
    expect((await rawMcp(c.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { x: "y".repeat(520 * 1024) } })).status).toBe(400);
    const chunks = new ReadableStream({
      start(ctrl) {
        for (let i = 0; i < 6; i++) ctrl.enqueue(new TextEncoder().encode("z".repeat(100 * 1024)));
        ctrl.close();
      },
    });
    const res = await mcpPost(new Request(`${APP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${c.tokens.access_token}`, "x-forwarded-for": testIp() }, body: chunks, duplex: "half" } as RequestInit));
    expect(res.status).toBe(400);
  });

  it("Schreibwerkzeuge: ganz oder gar nicht", async () => {
    const { workspace, user } = await makeWorkspace("MCP Atomar");
    const { submissionId } = await submission(workspace.id, user.id);
    const foreign = await makeWorkspace("MCP Atomar fremd");
    const { submissionId: theirs } = await submission(foreign.workspace.id, foreign.user.id);
    const c = await obtainTokens(user.id, workspace.id);
    const client = await connect(c.tokens.access_token);
    const st = await client.callTool({ name: "einsendung_status_setzen", arguments: { einsendung_ids: [submissionId, theirs], status: "done" } });
    expect(st.isError).toBe(true);
    expect(json(st).error).toBe("not_found");
    const tg = await client.callTool({ name: "einsendung_tags_aendern", arguments: { einsendung_ids: [submissionId, theirs], hinzufuegen: ["eilig"] } });
    expect(tg.isError).toBe(true);
    const mine = await db.query.submissions.findFirst({ where: eq(schema.submissions.id, submissionId) });
    expect(mine).toMatchObject({ status: "new", tags: [] });
    expect((await db.query.submissions.findFirst({ where: eq(schema.submissions.id, theirs) }))!.status).toBe("new");
    await client.close();
  });
});

describe("Härtung Registrierung und Zustimmung", () => {
  it("nur zugelassene Rücksprungadressen; Loopback mit beliebigem Port und Pfad", async () => {
    for (const uri of ["https://evil.example/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback", "https://claude.ai/anderer/pfad", "http://claude.ai/api/mcp/auth_callback"]) {
      const r = await register({ redirect_uris: [uri] });
      expect(r.status, uri).toBe(400);
      expect((await r.json()).error).toBe("invalid_redirect_uri");
    }
    for (const uri of ["http://localhost:6274/oauth/callback", "http://127.0.0.1:33418/x/y", "https://claude.com/api/mcp/auth_callback"]) expect((await register({ redirect_uris: [uri] })).status, uri).toBe(201);
    // Einträge: exakt, Ursprung, Pfad-Präfix
    const allow = ["https://a.example/cb", "https://b.example", "https://c.example/oauth/"];
    expect(redirectUriAllowed("https://a.example/cb", allow)).toBe(true);
    expect(redirectUriAllowed("https://a.example/cb2", allow)).toBe(false);
    expect(redirectUriAllowed("https://b.example/irgendwo", allow)).toBe(true);
    expect(redirectUriAllowed("https://c.example/oauth/cb", allow)).toBe(true);
    expect(redirectUriAllowed("https://c.example/oauthx", allow)).toBe(false);
    expect(redirectUriAllowed("https://c.example.evil/oauth/cb", allow)).toBe(false);
  });

  it("Client, dessen Adresse nicht mehr zugelassen ist, kommt nicht zur Zustimmung", async () => {
    const id = `plcc_${shortId(22)}`;
    await db.insert(schema.oauthClients).values({ id, name: "Alt", redirectUris: ["https://evil.example/cb"] });
    const { workspace, user } = await makeWorkspace("MCP Alt-Client");
    const session = await newSession(user.id, workspace.id);
    const r = await getAuthorize(authorizeUrl(id, pkce().challenge, { redirect_uri: "https://evil.example/cb" }), session);
    expect(r.status).toBe(400);
    expect(r.headers.get("location")).toBeNull();
  });

  it("Name ohne Format- und Steuerzeichen; Rücksprung-Host deutlich auf der Zustimmungsseite", async () => {
    expect(cleanClientName("Cl\u202Eaude\u200B\u2066 Desktop\u0007")).toBe("Claude Desktop");
    expect(cleanClientName("\u200B\u200D")).toBe("KI-Assistent");
    const reg = await (await register({ redirect_uris: [CALLBACK], client_name: "Cla\u202Eude" })).json();
    expect(reg.client_name).toBe("Claude");
    const { workspace, user } = await makeWorkspace("MCP Host");
    const session = await newSession(user.id, workspace.id);
    const html = await (await getAuthorize(authorizeUrl(reg.client_id, pkce().challenge), session)).text();
    expect(html).toMatch(/<p class="target">Nach der Zustimmung geht es zurück an <strong>claude\.ai<\/strong>/);
  });

  it("zu lange Anfrage: 400 vorab, nie ein abgeschnittener Rücksprung", async () => {
    const reg = await (await register()).json();
    const { challenge } = pkce();
    const long = await getAuthorize(authorizeUrl(reg.client_id, challenge, { state: "s".repeat(1900) }));
    expect(long.status).toBe(400);
    expect(long.headers.get("location")).toBeNull();
    // Größte zulässige Anfrage übersteht den Weg über die Anmeldung unverändert
    const ok = await getAuthorize(authorizeUrl(reg.client_id, challenge, { state: "s".repeat(1500) }));
    expect(ok.status).toBe(302);
    const next = new URL(ok.headers.get("location")!).searchParams.get("next")!;
    expect(next.length).toBeGreaterThan(1500);
    expect(safeNextPath(next)).toBe(next);
  });
});

/* ---------------- Zweite Prüfrunde ---------------- */

describe("Prüfrunde 2", () => {
  it("M1: JSON-RPC-Batches werden abgewiesen, nichts wird ausgeführt", async () => {
    const { workspace, user } = await makeWorkspace("MCP Batch");
    const { submissionId } = await submission(workspace.id, user.id);
    const c = await obtainTokens(user.id, workspace.id);
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "einsendung_status_setzen", arguments: { einsendung_ids: [submissionId], status: "done" } } });
    const r = await rawMcp(c.tokens.access_token, [call(1), call(2)]);
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe(-32600);
    expect((await db.query.submissions.findFirst({ where: eq(schema.submissions.id, submissionId) }))!.status).toBe("new");
    expect((await rawMcp(c.tokens.access_token, [])).status).toBe(400);
  });

  it("M1: Antworten über der Gesamtgrenze werden verworfen", async () => {
    const small = await cappedResponse(new Response(JSON.stringify({ a: "x".repeat(10) }), { headers: { "content-type": "application/json" } }), 1000);
    expect(small?.headers.get("cache-control")).toBe("no-store");
    expect(await small?.json()).toEqual({ a: "xxxxxxxxxx" });
    expect(await cappedResponse(new Response("ü".repeat(600)), 1000)).toBeNull();
    expect((await cappedResponse(new Response(null, { status: 202 }), 10))?.status).toBe(202);
  });

  it("L1: Wiederholfenster nur mit Zugriff auf den Workspace", async () => {
    const { workspace, user } = await makeWorkspace("MCP Replay-Rolle");
    const c = await obtainTokens(user.id, workspace.id);
    expect((await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).status).toBe(200);
    // Mitgliedschaft am Dienst vorbei weg: auch die Wiederholung binnen 30 s scheitert
    await db.delete(schema.memberships).where(eq(schema.memberships.userId, user.id));
    const replay = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    expect(replay.status).toBe(400);
    expect(JSON.stringify(await replay.json())).not.toContain("plca_");

    const b = await makeWorkspace("MCP Replay-gesperrt");
    const d = await obtainTokens(b.user.id, b.workspace.id);
    expect((await token({ grant_type: "refresh_token", refresh_token: d.tokens.refresh_token, client_id: d.clientId })).status).toBe(200);
    await db.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, b.user.id));
    expect((await token({ grant_type: "refresh_token", refresh_token: d.tokens.refresh_token, client_id: d.clientId })).status).toBe(400);
  });

  it("L2: parallele Einlösungen – genau eine gewinnt, ihr Grant wird widerrufen", async () => {
    const { workspace, user } = await makeWorkspace("MCP Code-Rennen");
    const c = await obtainCode(user.id, workspace.id);
    const params = { grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier };
    const res = await Promise.all([token(params), token(params), token(params)]);
    const statuses = res.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400, 400]);
    const winner = await res.find((r) => r.status === 200)!.json();
    expect((await rawMcp(winner.access_token)).status).toBe(401);
    expect(await grantRevoked(user.id, workspace.id)).toBe(true);
    expect(await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.userId, user.id))).toHaveLength(1);
  });

  it("L2: ein Fehlversuch verbraucht den Code trotz Transaktion", async () => {
    const { workspace, user } = await makeWorkspace("MCP Code-Fehlversuch");
    const c = await obtainCode(user.id, workspace.id);
    const bad = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: pkce().verifier });
    expect(bad.status).toBe(400);
    const good = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier });
    expect(good.status).toBe(400);
  });

  it("L4: kodierte Schrägstriche, Backslashes und Punktsegmente scheitern auch bei Präfix-Einträgen", () => {
    const allow = ["https://c.example/oauth/", "https://b.example"];
    for (const uri of ["https://c.example/oauth/%2F..%2Fadmin", "https://c.example/oauth/%2fx", "https://c.example/oauth/%5Cx", "https://c.example/oauth/%2e%2e/x", "https://c.example/oauth/%2E/x", "https://c.example/oauth/..%5c", "https://b.example/a\\b", "https://c.example/oauth/../x", "https://c.example/oauth/./cb", "http://127.0.0.1:5000/%2F"])
      expect(redirectUriAllowed(uri, allow), uri).toBe(false);
    expect(redirectUriAllowed("https://c.example/oauth/cb.v2", allow)).toBe(true);
  });

  it("L5: Nachfolgepaar wird gelöscht, sobald es benutzt ist", async () => {
    const { workspace, user } = await makeWorkspace("MCP Nachfolger");
    const c = await obtainTokens(user.id, workspace.id);
    const t2 = await (await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).json();
    const row = async (t: string) => (await db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, sha256(t))))[0];
    expect((await row(c.tokens.refresh_token)).successor).toBeTruthy();
    const t3 = await (await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: c.clientId })).json();
    expect((await row(c.tokens.refresh_token)).successor).toBeNull();
    expect((await row(t2.refresh_token)).successor).toBeTruthy();
    expect(t3.refresh_token).toBeTruthy();
  });

  it("L6: Index auf oauth_codes.user_id, CHECK auf oauth_tokens.kind", async () => {
    const idx = await db.execute(sql`select indexdef from pg_indexes where tablename = 'oauth_codes' and indexname = 'oauth_codes_user_idx'`);
    expect(JSON.stringify(idx)).toContain("user_id");
    const { workspace, user } = await makeWorkspace("MCP Check");
    const c = await obtainTokens(user.id, workspace.id);
    const g = await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.userId, user.id) });
    await expect(db.execute(sql`insert into oauth_tokens (token_hash, grant_id, kind, expires_at) values (${randomToken()}, ${g!.id}, 'admin', now())`)).rejects.toThrow();
    expect(c.tokens.access_token).toBeTruthy();
  });

  it("D1: Statuswechsel ist als Wirkung nach außen gekennzeichnet und erklärt", async () => {
    const { workspace, user } = await makeWorkspace("MCP Außenwirkung");
    const c = await obtainTokens(user.id, workspace.id);
    const client = await connect(c.tokens.access_token);
    const { tools } = await client.listTools();
    const st = tools.find((t) => t.name === "einsendung_status_setzen")!;
    expect(st.annotations?.openWorldHint).toBe(true);
    expect(st.description).toMatch(/E-Mails/);
    expect(st.description).toMatch(/Webhooks/);
    expect(st.description).toMatch(/Bestätigung/);
    expect(client.getInstructions()).toMatch(/E-Mails und Webhooks/);
    await client.close();
  });
});

/* ---------------- Dritte Prüfrunde ---------------- */

const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`nicht fertig nach ${ms} ms (Verbindungspool blockiert?)`)), ms))]);

describe("Prüfrunde 3", () => {
  it("H1: mehr parallele Code-Einlösungen als der Pool Verbindungen hat, ohne Blockade", async () => {
    const { workspace, user } = await makeWorkspace("MCP Pool Codes");
    const codes = [];
    for (let i = 0; i < 14; i++) codes.push(await obtainCode(user.id, workspace.id));
    const res = await within(
      20_000,
      Promise.all(codes.map((c) => token({ grant_type: "authorization_code", code: c.code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier }))),
    );
    expect(res.map((r) => r.status)).toEqual(codes.map(() => 200));
    await within(5_000, db.execute(sql`select 1`));
    // Netz: hängende Transaktionen beendet Postgres nach 60 s
    expect(JSON.stringify(await db.execute(sql`show idle_in_transaction_session_timeout`))).toContain("1min");
  }, 60_000);

  it("H1: mehr parallele Erneuerungen als der Pool Verbindungen hat, ohne Blockade", async () => {
    const { workspace, user } = await makeWorkspace("MCP Pool Refresh");
    const all = [];
    for (let i = 0; i < 14; i++) all.push(await obtainTokens(user.id, workspace.id));
    // Je Zugang zweimal dasselbe Token: Rotation und Wiederholfenster gleichzeitig
    const res = await within(
      20_000,
      Promise.all(all.flatMap((c) => [0, 1].map(() => token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })))),
    );
    expect(res.every((r) => r.status === 200)).toBe(true);
    await within(5_000, db.execute(sql`select 1`));
  }, 60_000);

  it("N1: auch formal gültige, aber falsche Tokens werden ab 300 Fehlversuchen je IP ohne Datenbank abgewiesen", async () => {
    const ip = "203.0.113.99";
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await rawMcp(`plca_${randomToken()}`, undefined, ip)).status;
    expect(last).toBe(429);
    const { workspace, user } = await makeWorkspace("MCP IP hart");
    const c = await obtainTokens(user.id, workspace.id);
    expect((await rawMcp(c.tokens.access_token, undefined, ip)).status).toBe(429);
    expect((await rawMcp(c.tokens.access_token)).status).toBe(200);
  });
});
