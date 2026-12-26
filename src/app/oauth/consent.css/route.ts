import { CONSENT_CSS, mcpEnabled, notFound } from "@/server/oauth/http";

export function GET() {
  if (!mcpEnabled()) return notFound();
  return new Response(CONSENT_CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
}
