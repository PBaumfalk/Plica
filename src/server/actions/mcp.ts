"use server";
import { revalidatePath } from "next/cache";
import { can } from "../auth/rbac";
import { assertViewer } from "../auth/session";
import { findGrant, revokeGrant } from "../oauth/service";
import { action, fail, ok, type ActionResult } from "./result";

/**
 * Verbundene Anwendung (OAuth-Zugang eines KI-Assistenten) widerrufen.
 * Jede Rolle darf eigene Zugänge trennen; Inhaber und Administratoren (tokens.manage) alle im Workspace.
 */
export async function revokeMcpGrantAction(grantId: string): Promise<ActionResult<null>> {
  return action(async () => {
    // forms.read hat jede Rolle – die Prüfung auf eigene bzw. alle Zugänge folgt
    const v = await assertViewer("forms.read");
    const g = await findGrant(v.workspace.id, grantId, v.user.id, can(v.role, "tokens.manage"));
    if (!g || g.revokedAt) return fail("Verbindung nicht gefunden oder bereits getrennt.");
    await revokeGrant(g.id, { userId: v.user.id, reason: g.userId === v.user.id ? "user" : "admin" });
    revalidatePath("/einstellungen/verbindungen");
    return ok(null);
  });
}
