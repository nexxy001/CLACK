/** See gocryptfs-check.Dockerfile. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { KeyManager } from "../src/keys.ts";
import { GocryptfsStorage } from "../src/storage/gocryptfs.ts";

const root = await mkdtemp("/tmp/clack-");
execFileSync("chmod", ["711", root]); // mkdtemp makes it 0700
const storage = new GocryptfsStorage({ root, keys: new KeyManager(randomBytes(32)) });
const scope = { ownerId: "agent", secret: randomBytes(16).toString("hex") };
const base = join(root, "desktops", "desk-1");
const file = join(base, "plain", "cookies");

await storage.create("desk-1", scope);
assert.equal((await stat(join(base, "plain"))).uid, 1000, "/data belongs to the desktop user");
const asDesktop = ["--reuid=1000", "--regid=1000", "--clear-groups", "sh", "-c"];
execFileSync("setpriv", [...asDesktop, `echo top-secret > ${file}`]);

// Parallel file creation, which fails at random if gocryptfs runs as root.
const stress = `
import os, shutil, threading
failed = []
def work(n):
    for i in range(150):
        path = "${join(base, "plain")}/s%d-%d" % (n, i)
        try:
            os.mkdir(path); os.symlink("x", path + "/link"); open(path + "/file", "w").close(); shutil.rmtree(path)
        except OSError as error: failed.append(str(error))
threads = [threading.Thread(target=work, args=(n,)) for n in range(12)]
[t.start() for t in threads]; [t.join() for t in threads]
assert not failed, "%d failures, e.g. %s" % (len(failed), failed[0])
`;
execFileSync("setpriv", [...asDesktop.slice(0, 3), "python3", "-c", stress]);
assert.equal((await stat(file)).uid, 1000, "new files belong to the desktop user");

await storage.lock("desk-1");
assert.deepEqual(await readdir(join(base, "plain")), [], "no plaintext while locked");
const cipher = await readdir(join(base, "cipher"));
assert.ok(!cipher.includes("cookies"), "file names are encrypted");
for (const name of cipher) {
  assert.ok(!(await readFile(join(base, "cipher", name))).includes("top-secret"));
}
await assert.rejects(storage.unlock("desk-1", { ...scope, secret: "wrong-secret-0123456789" }));

await storage.unlock("desk-1", scope);
assert.equal(await readFile(file, "utf8"), "top-secret\n", "data survives lock and unlock");

execFileSync("pkill", ["-9", "gocryptfs"]);
await assert.rejects(readFile(file), "a killed gocryptfs leaves a dead mount");
await storage.unlock("desk-1", scope);
assert.equal(await readFile(file, "utf8"), "top-secret\n", "recovers from a dead mount");
await storage.destroy("desk-1");
await assert.rejects(stat(base));
console.log("gocryptfs check passed");
