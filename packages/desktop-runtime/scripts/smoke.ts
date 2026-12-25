/**
 * End-to-end check against real Docker. Builds Dockerfile.desktop, logs in to a
 * small test site through the Chromium GUI, then proves that the login and a
 * file in /data survive a container restart and a snapshot restore.
 *
 *   pnpm desktop:smoke [--skip-build] [--keep]
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DockerRuntimeDriver, loadRuntimeConfig, type AgentScope } from "../src/index.ts";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = join(packageDir, ".smoke-output");
const keep = process.argv.includes("--keep");
const run = randomBytes(3).toString("hex");
const original = `smoke-${run}`;
const clone = `smoke-${run}-clone`;
const SITE = "http://127.0.0.1:8099";

const config = loadRuntimeConfig({
  ...process.env,
  NODE_ENV: "development",
  // Throwaway key and storage, so a real setup is never touched.
  CLACK_MASTER_KEY: randomBytes(32).toString("base64"),
  CLACK_STORAGE_ROOT: join(outputDir, "storage"),
});
const scope: AgentScope = { ownerId: "smoke-agent", secret: randomBytes(24).toString("hex") };
const driver = new DockerRuntimeDriver({ config });

const startedAt = Date.now();
const step = (message: string) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1).padStart(5)}s] ${message}`);
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`FAILED: ${message}`);
  step(`ok  ${message}`);
}

async function shell(desktopId: string, command: string, timeoutMs = 15_000): Promise<string> {
  const result = await (await driver.control(desktopId)).shell({ command, timeoutMs });
  if (result.exitCode !== 0) {
    throw new Error(`Shell failed (${result.exitCode}): ${command}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

/** A login page whose persistent cookie is random per login. */
const LOGIN_SITE = `
import http.server, secrets, os
STATE = "/data/home/site"
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, body, headers=()):
        self.send_response(200)
        self.send_header("content-type", "text/html")
        for h in headers: self.send_header(*h)
        self.end_headers()
        self.wfile.write(body.encode())
    def do_GET(self):
        if self.path.startswith("/whoami"):
            with open(STATE + "/seen-" + self.path.split("?")[1], "w") as f:
                f.write(self.headers.get("cookie") or "none")
            self.reply("<title>whoami</title><h1>" + (self.headers.get("cookie") or "logged out") + "</h1>")
        elif self.path == "/input":
            self.reply("""<title>input</title><body style="margin:0;height:5000px;user-select:none"><script>
const seen = new Set(); let down;
const saw = (name) => { seen.add(name); document.title = "input " + [...seen].sort().join(",") };
onclick = () => saw("click"); ondblclick = () => saw("double"); onscroll = () => saw("scroll");
oncontextmenu = (e) => { e.preventDefault(); saw("right") };
onmousedown = (e) => { down = e.clientX }; onmouseup = (e) => { if (e.clientX - down > 100) saw("drag") };
</script>""")
        elif self.path == "/login":
            self.reply("<title>login</title><form method=post>CLACK test login <input name=user autofocus> <button>Log in</button></form>")
        else:
            self.send_error(404)
    def do_POST(self):
        user = self.rfile.read(int(self.headers["content-length"])).decode()
        token = secrets.token_hex(8)
        with open(STATE + "/issued", "w") as f: f.write(user + " session=" + token)
        self.reply("<title>welcome</title><h1>Logged in</h1>",
                   [("set-cookie", "session=" + token + "; Max-Age=86400; Path=/; HttpOnly")])
os.makedirs(STATE, exist_ok=True)
http.server.ThreadingHTTPServer(("127.0.0.1", 8099), H).serve_forever()
`;

async function startSite(desktopId: string) {
  await shell(desktopId, "nohup python3 /data/home/site.py >/dev/null 2>&1 &");
  await shell(desktopId, `curl -s --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null ${SITE}/login`);
}

/** Waits until the focused window's title starts with `title`. */
async function titleIs(desktopId: string, title: string, seconds: number): Promise<boolean> {
  const loop = `for i in $(seq ${seconds * 10}); do case "$(xdotool getactivewindow getwindowname 2>/dev/null)" in "${title} - "*) echo yes; exit;; esac; sleep 0.1; done`;
  return (await shell(desktopId, loop, seconds * 2000 + 5000)) === "yes";
}

/** Types a URL into the address bar, as an agent would, until the page opens. */
async function browse(desktopId: string, url: string, title: string) {
  const desktop = await driver.control(desktopId);
  // Early attempts can land before the browser accepts keyboard input.
  for (let attempt = 0; attempt < 6; attempt++) {
    await desktop.key("ctrl+l");
    await desktop.type(url);
    await desktop.key("Return");
    if (await titleIs(desktopId, title, 4)) return;
  }
  throw new Error(`FAILED: could not open ${url}`);
}

/** Opens a page in the real browser and returns the cookie it sent. */
async function cookieSentBy(desktopId: string, label: string): Promise<string> {
  await startSite(desktopId);
  await browse(desktopId, `${SITE}/whoami?${label}`, "whoami");
  return shell(desktopId, `cat /data/home/site/seen-${label}`);
}

async function screenshot(desktopId: string, name: string) {
  const shot = await (await driver.control(desktopId)).screenshot({ format: "png" });
  writeFileSync(join(outputDir, `${name}.png`), Buffer.from(shot.data ?? "", "base64"));
  return shot;
}

/** Reads the VNC greeting through websockify: version, then offered security. */
async function vncSecurityTypes(url: string): Promise<number[]> {
  const socket = new WebSocket(url, "binary");
  socket.binaryType = "arraybuffer";
  try {
    return await new Promise((resolve, reject) => {
      let greeted = false;
      setTimeout(() => reject(new Error("FAILED: VNC did not answer")), 5000).unref();
      socket.onerror = () => reject(new Error("FAILED: VNC connection refused"));
      socket.onmessage = ({ data }) => {
        const bytes = Buffer.from(data as ArrayBuffer);
        if (greeted) return resolve([...bytes.subarray(1)]);
        greeted = bytes.toString().startsWith("RFB 003.008");
        socket.send(bytes);
      };
    });
  } finally {
    socket.close();
  }
}

async function main() {
  if (!process.argv.includes("--skip-build")) {
    step(`Building ${config.image}`);
    const build = spawnSync(
      "docker",
      ["build", "-f", "Dockerfile.desktop", "-t", config.image, "."],
      { cwd: packageDir, stdio: "inherit" },
    );
    if (build.status !== 0) throw new Error("docker build failed");
  }
  mkdirSync(outputDir, { recursive: true });

  await driver.createDesktop({ desktopId: original, scope });
  step(`Created desktop ${original}`);

  const status = await shell(original, "id -u; grep -E 'CapEff|NoNewPrivs|Seccomp:' /proc/self/status; cat /sys/fs/cgroup/memory.max");
  check(/^1000$/m.test(status), "runs as uid 1000");
  check(/CapEff:\s+0{16}/.test(status), "has no Linux capabilities");
  check(/NoNewPrivs:\s+1/.test(status) && /Seccomp:\s+2/.test(status), "no-new-privileges and seccomp are on");
  check(status.includes(String(config.resources.ramMb * 1024 * 1024)), `memory is capped at ${config.resources.ramMb} MB`);
  check((await shell(original, "touch /etc/x 2>/dev/null || echo readonly")) === "readonly", "root filesystem is read-only");
  check(!/CLACK_CONTROL_TOKEN|CLACK_VNC_PASSWORD/.test(await shell(original, "env")), "secrets are not in the shell environment");

  // Log in through the GUI.
  const control = await driver.control(original);
  await shell(original, `cat > /data/home/site.py <<'PY'\n${LOGIN_SITE}\nPY`);
  await startSite(original);
  await browse(original, `${SITE}/login`, "login");
  if (config.chromiumSandbox === "userns") {
    // Sandboxed renderers live in a nested PID namespace, so they have two PIDs.
    const nested = await shell(original, "grep -lE '^NSpid:\\s+[0-9]+\\s+[0-9]+' /proc/[0-9]*/status 2>/dev/null | wc -l");
    check(Number(nested) > 0, "Chromium's own sandbox is active");
  }
  await control.type("clack-agent");
  await control.key("Return");
  check(await titleIs(original, "welcome", 10), "submitted the login form");
  const issued = await shell(original, "cat /data/home/site/issued");
  check(issued.startsWith("user=clack-agent "), "logged in by typing into Chromium");
  const session = issued.split(" ")[1];
  const shot = await screenshot(original, "1-logged-in");
  check(shot.width === 1280 && shot.height === 800, "screenshot is 1280x800");

  // Every other input action, confirmed by events the page received.
  await browse(original, `${SITE}/input`, "input");
  await shell(original, "sleep 1"); // Chromium ignores clicks until the page has painted.
  await control.click({ x: 300, y: 300 });
  await control.click({ x: 300, y: 300, button: "right" });
  await control.doubleClick({ x: 700, y: 500 });
  await control.drag({ fromX: 300, fromY: 400, toX: 600, toY: 400 });
  await control.scroll({ x: 640, y: 400, dy: 5 });
  check(await titleIs(original, "input click,double,drag,right,scroll", 5), "click, right-click, double-click, drag and scroll reach the page");
  const webp = await control.screenshot({ format: "webp", output: "file" });
  check((await shell(original, `head -c 12 ${webp.path}`)).endsWith("WEBP"), "WebP screenshot saved in /data");
  const vnc = await vncSecurityTypes((await driver.vncEndpoint(original)).url);
  check(vnc.length === 1 && vnc[0] === 2, "VNC answers over WebSocket and requires a password");

  const note = randomBytes(16).toString("hex");
  await shell(original, `echo ${note} > /data/home/note.txt`);

  // Restart.
  await driver.restartDesktop(original, scope);
  step("Restarted the container");
  check((await shell(original, "cat /data/home/note.txt")) === note, "file in /data survived the restart");
  check((await cookieSentBy(original, "restart")) === session, "Chromium login survived the restart");
  await screenshot(original, "2-after-restart");

  // Snapshot into a brand new desktop. The original is stopped to save RAM.
  const snapshot = await driver.createSnapshot(original, scope);
  step(`Snapshot v${snapshot.version}, ${(snapshot.sizeBytes / 1e6).toFixed(1)} MB encrypted`);
  await driver.stopDesktop(original);
  step("Stopped the original desktop");
  await driver.createDesktop({ desktopId: clone, scope, snapshotId: snapshot.snapshotId });
  step(`Created desktop ${clone} from the snapshot`);
  check((await shell(clone, "cat /data/home/note.txt")) === note, "file restored into a new desktop");
  check((await cookieSentBy(clone, "clone")) === session, "Chromium login restored into a new desktop");
  await screenshot(clone, "3-restored-clone");

  // Restore over an existing desktop.
  await shell(clone, "echo changed > /data/home/note.txt; touch /data/home/extra");
  const restored = await driver.restoreSnapshot({ desktopId: clone, snapshotId: snapshot.snapshotId, scope });
  const after = await shell(clone, "cat /data/home/note.txt; ls /data/home/extra 2>/dev/null || echo gone");
  check(after === `${note}\ngone`, "restoring in place replaced /data");
  check(restored.safetySnapshot?.version === 1, "a safety snapshot of the old data was kept");
}

async function cleanup() {
  if (keep) return step(`Kept ${original}, ${clone} and ${outputDir}`);
  for (const id of [original, clone]) await driver.destroyDesktop(id);
  rmSync(join(outputDir, "storage"), { recursive: true, force: true });
  step("Removed smoke-test desktops and snapshots");
}

try {
  await main();
  step(`PASSED. Screenshots: ${outputDir}`);
} catch (error) {
  console.error(error);
  for (const id of [original, clone]) await screenshot(id, `failure-${id}`).catch(() => {});
  process.exitCode = 1;
} finally {
  await cleanup();
}
