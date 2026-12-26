/** Metadaten der geschützten Ressource (RFC 9728). */
import { mcpEnabled, notFound, oauthJson } from "@/server/oauth/http";
import { mcpResource, SCOPES_SUPPORTED } from "@/server/oauth/service";
import { config } from "@/server/config";

export function GET() {
  if (!mcpEnabled()) return notFound();
  return oauthJson({ resource: mcpResource(), authorization_servers: [config().APP_URL], bearer_methods_supported: ["header"], scopes_supported: [...SCOPES_SUPPORTED], resource_name: "PLICA" });
}
