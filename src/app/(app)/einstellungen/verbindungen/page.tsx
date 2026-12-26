import { requireViewer } from "@/server/auth/session";
import { can } from "@/server/auth/rbac";
import { config } from "@/server/config";
import { listGrants, SCOPE_WRITE } from "@/server/oauth/service";
import { Section, Stack } from "@/components/settings/section";
import { ConnectedApps } from "@/components/settings/connected-apps";

export const metadata = { title: "Verbundene Anwendungen" };

export default async function ConnectionsPage() {
  const v = await requireViewer();
  const all = can(v.role, "tokens.manage");
  const enabled = config().MCP_ENABLED;
  const grants = enabled ? await listGrants({ workspaceId: v.workspace.id, userId: all ? undefined : v.user.id }) : [];
  return (
    <Stack>
      <Section
        id="verbindungen"
        title="Verbundene Anwendungen"
        description={
          enabled
            ? "KI-Assistenten wie Claude greifen über MCP mit deinen Rechten auf diesen Workspace zu – nie mit mehr, als deine Rolle erlaubt. Trenne Verbindungen, die du nicht mehr brauchst."
            : "Die Anbindung von KI-Assistenten (MCP) ist auf dieser Instanz ausgeschaltet. Sie wird mit MCP_ENABLED=true eingeschaltet."
        }
      >
        {enabled && (
          <ConnectedApps
            mcpUrl={`${config().APP_URL}/mcp`}
            showOwner={all}
            currentUser={v.user.id}
            grants={grants.map((g) => ({
              id: g.id,
              clientName: g.clientName,
              write: g.scope.split(" ").includes(SCOPE_WRITE),
              userName: g.userName,
              userId: g.userId,
              workspaceName: g.workspaceName,
              createdAt: g.createdAt.toISOString(),
              lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
            }))}
          />
        )}
      </Section>
    </Stack>
  );
}
