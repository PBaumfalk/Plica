/** Metadaten des Autorisierungsservers (RFC 8414). */
import { config } from "@/server/config";
import { mcpEnabled, notFound, oauthJson } from "@/server/oauth/http";
import { SCOPES_SUPPORTED } from "@/server/oauth/service";

export function GET() {
  if (!mcpEnabled()) return notFound();
  const app = config().APP_URL;
  return oauthJson({
    issuer: app,
    authorization_endpoint: `${app}/oauth/authorize`,
    token_endpoint: `${app}/oauth/token`,
    registration_endpoint: `${app}/oauth/register`,
    revocation_endpoint: `${app}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES_SUPPORTED],
    authorization_response_iss_parameter_supported: true,
  });
}
