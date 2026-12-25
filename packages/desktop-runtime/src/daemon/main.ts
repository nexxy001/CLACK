import { access, stat } from "node:fs/promises";
import { CONTROL_PORT } from "../protocol.ts";
import { createActions } from "./actions.ts";
import { run } from "./exec.ts";
import { createControlServer } from "./server.ts";

const token = process.env.CLACK_CONTROL_TOKEN ?? "";
// Shell commands inherit this process's environment.
delete process.env.CLACK_CONTROL_TOKEN;

const screen = {
  width: Number(process.env.CLACK_SCREEN_WIDTH ?? 1280),
  height: Number(process.env.CLACK_SCREEN_HEIGHT ?? 800),
};
const xSocket = `/tmp/.X11-unix/X${(process.env.DISPLAY ?? ":99").slice(1)}`;

async function succeeds(check: () => Promise<unknown>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch {
    return false;
  }
}

const server = createControlServer({
  token,
  screen,
  actions: createActions(screen),
  health: async () => {
    const display = await succeeds(() => access(xSocket));
    const storage = await succeeds(() => stat("/data/home"));
    const windows = ["search", "--onlyvisible", "--class", "chromium"];
    const chromium = (await run("xdotool", windows, { timeoutMs: 2000 })).exitCode === 0;
    // Chromium relaunches by itself, so a closed browser is not unhealthy.
    return { ok: display && storage, display, storage, chromium };
  },
});
server.listen(CONTROL_PORT, "0.0.0.0", () => {
  console.log(`clack: control daemon listening on ${CONTROL_PORT}`);
});
