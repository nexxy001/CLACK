"use client";
import { useCallback, useState } from "react";
import { call, type Snapshot } from "../lib/api.ts";
import { ago, megabytes } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useTask } from "../lib/hooks.tsx";
import { Block, Button, Problem } from "./ui.tsx";

const kinds = { manual: "", safety: ", before a restore", archive: ", when time ran out" };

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
    <Block
      title="Snapshots"
      aside={
        <Button disabled={blocked} onClick={() => run("create", () => call(api, `${base}/snapshot`, { method: "POST", token }))}>
          {task.busy === "create" ? "Saving…" : "Save snapshot"}
        </Button>
      }
    >
      <div className="space-y-5">
        <p className="text-muted">
          {humanControl
            ? "Hand the desktop back to your agent to save or restore."
            : "A private copy of your files and logins that you can go back to. The desktop pauses for a few seconds while it saves."}
        </p>
        <Problem>{task.error ?? error?.message}</Problem>
        {data?.snapshots.length === 0 && <p className="border-t border-line pt-5 font-semibold">Nothing saved yet.</p>}
        <ul className="divide-y divide-line border-line not-empty:border-y">
          {data?.snapshots.map((snapshot) => {
            const asked = confirming?.id === snapshot.id ? confirming.action : undefined;
            return (
              <li key={snapshot.id} className="py-4">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">
                      Saved {ago(snapshot.createdAt, now)}
                    </p>
                    <p className="text-sm text-muted">
                      Version {snapshot.version}, {megabytes(snapshot.sizeBytes)}{kinds[snapshot.kind]}
                    </p>
                  </div>
                  {asked ? (
                    <>
                      <Button size="small" kind="quiet" onClick={() => setConfirming(undefined)}>Cancel</Button>
                      {asked === "restore" ? (
                        <Button
                          size="small"
                          kind="primary"
                          disabled={blocked}
                          onClick={() => run(snapshot.id, () => call(api, `${base}/restore`, { method: "POST", token, body: { snapshotId: snapshot.id } }))}
                        >
                          Restore now
                        </Button>
                      ) : (
                        <Button
                          size="small"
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
                      <Button size="small" disabled={blocked} onClick={() => setConfirming({ id: snapshot.id, action: "restore" })}>
                        {task.busy === snapshot.id ? "Restoring…" : "Restore"}
                      </Button>
                      <Button size="small" kind="quiet" disabled={!!task.busy} onClick={() => setConfirming({ id: snapshot.id, action: "delete" })}>
                        Delete
                      </Button>
                    </>
                  )}
                </div>
                {asked === "restore" && (
                  <p className="mt-3 text-sm text-muted">This replaces what is on the desktop now. We save a snapshot of it first.</p>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Block>
  );
}
