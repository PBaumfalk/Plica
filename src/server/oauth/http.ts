/**
 * HTTP-Bausteine für OAuth und MCP: Abschalten über MCP_ENABLED, Antworten
 * ohne Cache, Formular-Körper lesen, Sitzungs-Cookie aus dem Request und die
 * skriptlose Zustimmungsseite.
 */
import "server-only";
import { cookieName } from "../auth/session";
import { config } from "../config";
import { OAuthError, resourceMetadataUrl } from "./service";

export const mcpEnabled = () => config().MCP_ENABLED;

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache", "x-content-type-options": "nosniff" };

export const notFound = () => new Response("Nicht gefunden", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE } });

export const oauthJson = (data: unknown, status = 200, headers?: Record<string, string>) => Response.json(data, { status, headers: { ...NO_STORE, ...headers } });

export function oauthError(e: unknown): Response {
  if (e instanceof OAuthError) return oauthJson({ error: e.code, error_description: e.message }, e.status);
  console.error("[oauth] Fehler:", e instanceof Error ? e.message : e);
  return oauthJson({ error: "server_error", error_description: "Interner Fehler." }, 500);
}

/** 401 für /mcp: verweist auf die Metadaten der geschützten Ressource (RFC 9728). */
export function mcpUnauthorized(invalidToken: boolean, message = "Anmeldung erforderlich.") {
  const err = invalidToken ? `, error="invalid_token", error_description="${message.replace(/"/g, "'")}"` : "";
  return oauthJson({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, 401, { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl()}"${err}` });
}

/** Körper als application/x-www-form-urlencoded oder JSON (höchstens `max` Bytes). */
export async function readParams(req: Request, max = 20_000): Promise<Record<string, string> | null> {
  const text = await readCapped(req, max);
  if (text === undefined) return null;
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    try {
      const o = JSON.parse(text) as unknown;
      if (!o || typeof o !== "object" || Array.isArray(o)) return null;
      return Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return null;
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** Körper lesen, aber nach `max` Bytes abbrechen – auch ohne oder mit falschem Content-Length. */
export async function readCapped(req: Request, max: number): Promise<string | undefined> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (!Number.isFinite(len) || len > max) return undefined;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Antwort des MCP-Transports puffern und begrenzen. null, wenn sie größer als `max` Bytes ist.
 * Setzt `Cache-Control: no-store`.
 */
export async function cappedResponse(res: Response, max: number): Promise<Response | null> {
  const text = await res.text();
  if (Buffer.byteLength(text) > max) return null;
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  headers.delete("content-length");
  return new Response(text || null, { status: res.status, headers });
}

export async function readJsonBody(req: Request, max: number): Promise<unknown> {
  const text = await readCapped(req, max);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Sitzungs-Cookie direkt aus dem Request (Route-Handler ohne cookies()). */
export function sessionToken(req: Request): string | undefined {
  const name = cookieName();
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/* ---------------- Zustimmungsseite ---------------- */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Eigene CSP der Zustimmungsseite: kein Skript, CSS nur aus /oauth/consent.css. */
export const CONSENT_CSP = "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/**
 * Wie CONSENT_CSP, aber das Formular darf zusätzlich zur Rücksprungadresse des Clients weiterleiten:
 * Chrome wendet form-action auch auf die Weiterleitung nach dem Absenden an.
 */
export const consentCsp = (redirectOrigin: string) => CONSENT_CSP.replace("form-action 'self'", `form-action 'self' ${redirectOrigin}`);

export function htmlPage(status: number, body: string, csp = CONSENT_CSP): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-frame-options": "DENY",
      // Nicht „no-referrer“: Chrome schickt dann beim Absenden „Origin: null“, die Origin-Prüfung schlüge fehl.
      // „same-origin“ gibt die Adresse nur an PLICA selbst weiter, nie an den Client.
      "referrer-policy": "same-origin",
      ...NO_STORE,
    },
  });
}

const page = (title: string, body: string) => `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="robots" content="noindex">
<title>${esc(title)} – PLICA</title>
<link rel="stylesheet" href="/oauth/consent.css">
</head>
<body>
<main class="card">
<p class="brand">PLICA</p>
${body}
</main>
</body>
</html>`;

export function messagePage(title: string, text: string) {
  return page(title, `<h1>${esc(title)}</h1>\n<p>${esc(text)}</p>`);
}

export function consentPage(input: { clientName: string; redirectHost: string; userName: string; userEmail: string; workspaceName: string; write: boolean; writeDenied: boolean; fields: Record<string, string> }) {
  const hidden = Object.entries(input.fields)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join("\n");
  const allowed = [
    "<li>Formulare und deren Felder lesen</li>",
    "<li>Einsendungen lesen, durchsuchen und zählen, freigegebene Dateien herunterladen</li>",
    ...(input.write ? ["<li>Status, Kennzeichnungen und Notizen von Einsendungen ändern</li>", "<li>Formular-Entwürfe anlegen und ändern (ohne Veröffentlichen)</li>"] : []),
  ].join("\n");
  return page(
    "Zugriff erlauben",
    `<h1>Zugriff erlauben?</h1>
<p><strong>${esc(input.clientName)}</strong> möchte im Namen von <strong>${esc(input.userName)}</strong> <span class="muted">(${esc(input.userEmail)})</span> auf den Workspace <strong>${esc(input.workspaceName)}</strong> zugreifen – ${input.write ? "<strong>lesend und schreibend</strong>" : "<strong>nur lesend</strong>"}.</p>
<p class="target">Nach der Zustimmung geht es zurück an <strong>${esc(input.redirectHost)}</strong>${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(input.redirectHost) ? " (ein Programm auf diesem Computer)" : ""}. Der Name „${esc(input.clientName)}“ stammt vom Programm selbst. Zulassen nur, wenn du die Verbindung gerade selbst gestartet hast und die Adresse passt.</p>
<p class="label">Erlaubt:</p>
<ul>
${allowed}
</ul>
<p class="label">Nicht möglich:</p>
<ul>
<li>Formulare veröffentlichen oder löschen, Einsendungen löschen oder komplett exportieren</li>
<li>Mitglieder, Rollen und Einstellungen verwalten</li>
</ul>
${input.writeDenied ? `<p class="note">Deine Rolle in diesem Workspace erlaubt keine Änderungen. Der Zugang wird nur lesend erteilt.</p>` : ""}
<p class="muted">Es gelten immer auch die Rechte deiner Rolle. Du kannst den Zugang jederzeit unter Einstellungen → Verbundene Anwendungen widerrufen. Für einen anderen Workspace wechsle ihn zuerst in PLICA und starte die Verbindung erneut.</p>
<form method="post" action="/oauth/authorize">
${hidden}
<div class="actions">
<button type="submit" name="decision" value="deny" class="secondary">Ablehnen</button>
<button type="submit" name="decision" value="allow" class="primary">Zulassen</button>
</div>
</form>`,
  );
}

export const CONSENT_CSS = `:root{color-scheme:light dark;--bg:#f3f1ec;--card:#fff;--text:#1f1d1a;--muted:#5e5a53;--primary:#1f3a5f;--on-primary:#fff;--border:#dcd8cf;--note:#fdf3dc}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--card:#201f1c;--text:#eeece8;--muted:#b3aea5;--primary:#8fb3e0;--on-primary:#0d1622;--border:#35332f;--note:#3a3220}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px}
.card{max-width:520px;width:100%;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px}
.brand{margin:0 0 8px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
h1{margin:0 0 12px;font-size:22px}
ul{padding-left:20px;margin-top:4px}
.label{margin:16px 0 0;font-weight:600;font-size:14px}
.muted{color:var(--muted);font-size:14px}
.target{border:1px solid var(--border);border-left:4px solid var(--primary);border-radius:8px;padding:10px 12px}
.target strong{font-size:18px;word-break:break-all}
.note{background:var(--note);border-radius:8px;padding:10px 12px;font-size:14px}
.actions{display:flex;gap:12px;justify-content:flex-end;margin-top:20px}
button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid var(--border);cursor:pointer}
button.primary{background:var(--primary);color:var(--on-primary);border-color:var(--primary)}
button.secondary{background:transparent;color:var(--text)}
button:focus-visible{outline:3px solid var(--primary);outline-offset:2px}
`;
