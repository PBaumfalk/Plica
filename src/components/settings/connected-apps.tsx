"use client";
import { Bot } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/share/copy-field";
import { Button } from "@/components/ui/button";
import { Badge, Empty } from "@/components/ui/misc";
import { Dialog, DialogContent } from "@/components/ui/overlays";
import { TimeAgo } from "@/components/ui/time-ago";
import { dateTime } from "@/lib/time";
import { revokeMcpGrantAction } from "@/server/actions/mcp";
import { useAction } from "./use-action";

type Grant = { id: string; clientName: string; write: boolean; userName: string; userId: string; workspaceName: string; createdAt: string; lastUsedAt: string | null };

export function ConnectedApps({ grants, mcpUrl, showOwner, currentUser }: { grants: Grant[]; mcpUrl: string; showOwner: boolean; currentUser: string }) {
  const router = useRouter();
  const a = useAction();
  const [revoke, setRevoke] = useState<Grant | null>(null);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-paper-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium text-muted">Adresse für den Connector</div>
          <code className="block truncate font-mono text-[13px]">{mcpUrl}</code>
        </div>
        <CopyButton text={mcpUrl} />
      </div>
      {grants.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line-strong">
          <Empty icon={<Bot />} title="Keine verbundenen Anwendungen">Füge PLICA in Claude als eigenen Connector mit der Adresse oben hinzu. Nach der Anmeldung und deiner Zustimmung erscheint die Verbindung hier.</Empty>
        </div>
      ) : (
        <ul className="divide-y divide-line rounded-md border border-line">
          {grants.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium">
                  {g.clientName}
                  <Badge tone={g.write ? "stamp" : "neutral"}>{g.write ? "Lesen und schreiben" : "Nur lesen"}</Badge>
                  {showOwner && g.userId === currentUser && <Badge>Eigene</Badge>}
                </div>
                <div className="mt-0.5 text-[12.5px] text-muted">
                  {showOwner && `${g.userName} · `}
                  {g.workspaceName} · verbunden {dateTime(g.createdAt)} · {g.lastUsedAt ? <TimeAgo at={g.lastUsedAt} prefix="zuletzt genutzt " /> : "noch nie genutzt"}
                </div>
              </div>
              <Button size="sm" variant="ghost" className="text-bad" onClick={() => setRevoke(g)}>Widerrufen</Button>
            </li>
          ))}
        </ul>
      )}
      {a.error && <p role="alert" className="text-[13px] text-bad">{a.error}</p>}
      <Dialog open={!!revoke} onOpenChange={(o) => !o && setRevoke(null)}>
        <DialogContent title="Verbindung widerrufen?" description={revoke ? `„${revoke.clientName}“ verliert sofort den Zugriff. Für eine neue Verbindung muss die Anwendung erneut zugelassen werden.` : undefined}>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRevoke(null)}>Abbrechen</Button>
            <Button
              variant="danger"
              loading={a.pending}
              onClick={() =>
                revoke &&
                a.run(() => revokeMcpGrantAction(revoke.id), () => {
                  setRevoke(null);
                  toast("Verbindung widerrufen");
                  router.refresh();
                })
              }
            >
              Widerrufen
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
