/** Ohne MCP_ENABLED gibt es weder /mcp noch OAuth: alle Routen antworten mit 404. */
import { describe, expect, it } from "vitest";
import { GET as protectedResource } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as asMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as authorizeGet, POST as authorizePost } from "@/app/oauth/authorize/route";
import { POST as registerPost } from "@/app/oauth/register/route";
import { POST as revokePost } from "@/app/oauth/revoke/route";
import { POST as tokenPost } from "@/app/oauth/token/route";
import { GET as mcpGet, POST as mcpPost } from "@/app/mcp/route";

const post = (path: string) => new Request(`http://localhost:4700${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

describe("MCP ausgeschaltet", () => {
  it("alle Routen 404", async () => {
    expect(process.env.MCP_ENABLED).toBeUndefined();
    const responses = await Promise.all([
      protectedResource(),
      asMetadata(),
      authorizeGet(new Request("http://localhost:4700/oauth/authorize?client_id=x")),
      authorizePost(post("/oauth/authorize")),
      registerPost(post("/oauth/register")),
      tokenPost(post("/oauth/token")),
      revokePost(post("/oauth/revoke")),
      mcpPost(post("/mcp")),
      mcpGet(),
    ]);
    for (const r of responses) expect(r.status).toBe(404);
  });
});
