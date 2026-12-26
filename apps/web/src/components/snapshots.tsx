"use client";
import { useCallback, useState } from "react";
import { call, type Snapshot } from "../lib/api.ts";
import { ago, megabytes } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useTask } from "../lib/hooks.tsx";
import { Button, Panel, Problem } from "./ui.tsx";

const kinds = { manual: "Saved", safety: "Saved before a restore", archive: "Saved when archived" };

export function Snapshots(props: { desktopId: string; token: string; running: boolean; humanControl: boolean }) {
  const { desktopId, token, running, humanControl } = props;
  const api = useApiUrl();
  const now = useNow(10_000);
  const base = `/v1/desktops/${desktopId}`;
  const list = useCallback(() => call<{ snapshots: Snapshot[] }>(api, `${base}/snapshots`, { token }), [api, base, token]);
  const { data, error, refresh } = usePolling(list, 15_000);
  const task = useTask();
  const [confirming, setConfirming] = useState<{ id: string; action: "restore" | "delete" }>();
  const blocked = !running || humanControl || !!task.busy;

  const run = (name: string, work: () => Promise<unknown>) =>
    task.run(name, async () => {
      setConfirming(undefined);
      await work();
      await refresh();
    });
  return (
    <Panel
      title="Snapshots"
      aside={
        <Button disabled={blocked} onClick={() => run("create", () => call(api, `${base}/snapshot`, { method: "POST", token }))}>
          {task.busy === "create" ? "Saving…" : "Create snapshot"}
        </Button>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-muted">
          {humanControl
            ? "Hand control back to the agent to save or restore."
            : "An encrypted copy of all files and browser logins. The desktop restarts for a few seconds."}
        </p>
        <Problem>{task.error ?? error?.message}</Problem>
        {data?.snapshots.length === 0 && <p>No snapshots yet.</p>}
        <ul className="divide-y divide-line">
          {data?.snapshots.map((snapshot) => {
            const asked = confirming?.id === snapshot.id ? confirming.action : undefined;
            return (
              <li key={snapshot.id} className="py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="mr-auto">
                    <p className="font-medium">Version {snapshot.version}</p>
                    <p className="text-xs text-muted">
                      {kinds[snapshot.kind]} {ago(snapshot.createdAt, now)}, {megabytes(snapshot.sizeBytes)}
                    </p>
                  </div>
                  {asked ? (
                    <>
                      <Button onClick={() => setConfirming(undefined)}>Cancel</Button>
                      {asked === "restore" ? (
                        <Button
                          kind="primary"
                          disabled={blocked}
                          onClick={() => run(snapshot.id, () => call(api, `${base}/restore`, { method: "POST", token, body: { snapshotId: snapshot.id } }))}
                        >
                          Replace current data
                        </Button>
                      ) : (
                        <Button
                          kind="danger"
                          disabled={!!task.busy}
                          onClick={() => run(snapshot.id, () => call(api, `/v1/snapshots/${snapshot.id}`, { method: "DELETE", token }))}
                        >
                          Delete for good
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      <Button disabled={blocked} onClick={() => setConfirming({ id: snapshot.id, action: "restore" })}>
                        {task.busy === snapshot.id ? "Working…" : "Restore"}
                      </Button>
                      <Button disabled={!!task.busy} onClick={() => setConfirming({ id: snapshot.id, action: "delete" })}>
                        Delete
                      </Button>
                    </>
                  )}
                </div>
                {asked === "restore" && (
                  <p className="mt-2 text-muted">The current data is saved as a new snapshot first.</p>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Panel>
  );
}
