// Ablauf: Ein KI-Assistent verbindet sich per OAuth (Zustimmungsseite im Produktions-Build) und nutzt /mcp.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { OWNER } from "./helpers";

test.use({ storageState: { cookies: [], origins: [] } });

// Loopback-Rücksprung wie bei Claude Code. Ein kleiner Server im Test nimmt ihn entgegen
// (page.route greift bei Weiterleitungen nicht).
const CALLBACK = "http://127.0.0.1:4799/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function registerClient(page: Page) {
  const r = await page.request.post("/oauth/register", { data: { client_name: "Test-Assistent", redirect_uris: [CALLBACK] } });
  expect(r.status()).toBe(201);
  return (await r.json()).client_id as string;
}

const BASE = `http://localhost:${process.env.E2E_PORT ?? 4711}`;

const authorizePath = (clientId: string, challenge: string) =>
  `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "e2e-state", scope: "plica:read plica:write offline_access", resource: `${BASE}/mcp` })}`;

test("Anmeldung, Zustimmung, Token und MCP-Aufruf; Widerruf in den Einstellungen", async ({ page }) => {
  // Discovery
  const meta = await page.request.get("/.well-known/oauth-authorization-server");
  expect(meta.status()).toBe(200);
  expect(meta.headers()["cache-control"]).toBe("no-store");
  const unauth = await page.request.post("/mcp", { data: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  expect(unauth.status()).toBe(401);
  expect(unauth.headers()["www-authenticate"]).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);

  const clientId = await registerClient(page);
  const { verifier, challenge } = pkce();
  const seen: URL[] = [];
  const catcher = createServer((req, res) => {
    seen.push(new URL(req.url ?? "/", "http://127.0.0.1:4799"));
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => catcher.listen(4799, "127.0.0.1", r));

  // Ohne Sitzung: zur Anmeldung, danach zurück zur Zustimmung
  await page.goto(authorizePath(clientId, challenge));
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel("E-Mail").fill(OWNER.email);
  await page.getByLabel("Passwort").fill(OWNER.password);
  const consentResponse = page.waitForResponse((r) => r.url().includes("/oauth/authorize?") && r.request().method() === "GET");
  await page.getByRole("button", { name: "Anmelden" }).click();
  const res = await consentResponse;
  await expect(page.getByRole("heading", { name: "Zugriff erlauben?" })).toBeVisible();
  await expect(page.getByText(OWNER.workspace)).toBeVisible();
  await expect(page.getByText("lesend und schreibend")).toBeVisible();

  // CSP der Route, nicht vom Proxy überschrieben: Weiterleitung zum Client erlaubt, kein sandbox
  const csp = (await res.allHeaders())["content-security-policy"];
  expect(csp).toContain("form-action 'self' http://127.0.0.1:4799");
  expect(csp).not.toContain("sandbox");
  expect((await res.allHeaders())["referrer-policy"]).toBe("same-origin");
  // Stylesheet geladen (CSP style-src 'self')
  await expect(page.locator("main.card")).toHaveCSS("border-radius", "12px");

  await page.getByRole("button", { name: "Zulassen" }).click();
  await expect.poll(() => seen[0]?.searchParams.get("code") ?? null).not.toBeNull();
  catcher.close();
  const cb = seen[0];
  expect(cb.searchParams.get("state")).toBe("e2e-state");
  expect(cb.searchParams.get("iss")).toBe(BASE);

  const tok = await page.request.post("/oauth/token", { form: { grant_type: "authorization_code", code: cb.searchParams.get("code")!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier } });
  expect(tok.status()).toBe(200);
  const tokens = await tok.json();
  expect(tokens.scope).toBe("plica:read plica:write");

  const call = () => page.request.post("/mcp", { headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const list = await call();
  expect(list.status()).toBe(200);
  expect(list.headers()["cache-control"]).toBe("no-store");
  expect((await list.json()).result.tools.map((t: { name: string }) => t.name)).toContain("einsendung_status_setzen");

  // Verbundene Anwendungen: anzeigen und widerrufen
  await page.goto("/einstellungen/verbindungen");
  await expect(page.getByText("Test-Assistent")).toBeVisible();
  await page.getByRole("button", { name: "Widerrufen" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Widerrufen" }).click();
  await expect(page.getByText("Keine verbundenen Anwendungen")).toBeVisible();
  expect((await call()).status()).toBe(401);
});

test("Fehlerhafte Anfrage leitet nicht weiter", async ({ page }) => {
  const clientId = await registerClient(page);
  const r = await page.goto(`/oauth/authorize?response_type=token&client_id=${clientId}&redirect_uri=${encodeURIComponent(CALLBACK)}`);
  expect(r?.status()).toBe(400);
  await expect(page.getByRole("heading", { name: "Anfrage ungültig" })).toBeVisible();
  await expect(page).toHaveURL(/\/oauth\/authorize/);
});
