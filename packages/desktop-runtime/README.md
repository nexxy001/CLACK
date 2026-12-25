# @clack/desktop-runtime

Persistent, encrypted Linux desktops for CLACK ($CLACK): the container image, the
`RuntimeDriver` that manages it, and the snapshot and storage encryption.

Run from the repository root:

| Command | What it does |
| --- | --- |
| `pnpm desktop:smoke` | Builds the image, logs in through the real Chromium GUI, and checks that the login and a file survive a restart and a snapshot restore. Add `--skip-build` or `--keep`. |
| `pnpm desktop:build` | Builds `clack/desktop:dev`. |
| `pnpm test` | Unit tests. No Docker needed. |
| `pnpm --filter @clack/desktop-runtime check:gocryptfs` | Runs the Linux encryption backend against the real `gocryptfs` in a container. |

## Usage

```ts
import { DockerRuntimeDriver, loadRuntimeConfig } from "@clack/desktop-runtime";

const driver = new DockerRuntimeDriver({ config: loadRuntimeConfig() });
const scope = { ownerId: "agent-1", secret: agentSecret }; // at least 16 characters
const { desktopId } = await driver.createDesktop({ scope });
const desktop = await driver.control(desktopId); // fetch again after a restart
await desktop.click({ x: 640, y: 400 });
const snapshot = await driver.createSnapshot(desktopId, scope);
```

Settings are described in the root `.env.example`.

## Encryption

A random data key encrypts each desktop and each snapshot. It is stored wrapped by
a key derived from `CLACK_MASTER_KEY` **and** the agent's secret, so losing either
one makes the data unrecoverable.

- `dev-local`: live data sits in an ordinary Docker volume, **unencrypted**. Only
  snapshots are encrypted. Refused when `NODE_ENV=production`.
- `gocryptfs`: live data is encrypted on the host and locked while suspended.

A snapshot stops a running desktop for a few seconds, so that Chromium writes its
logins to disk and the copy is consistent.

## Linux production hosts

- Install `gocryptfs` and `fuse3`, and add `user_allow_other` to `/etc/fuse.conf`.
- Run the control plane as root. gocryptfs itself runs as uid 1000, which needs
  search permission on every folder above `CLACK_STORAGE_ROOT`.
- gocryptfs processes are children of the control plane. Under systemd set
  `KillMode=process`, or restarting the service unmounts running desktops.
- Desktops do not start by themselves after a host reboot, because their storage is
  locked. Call `startDesktop`.
- Allow unprivileged user namespaces, which Chromium's sandbox needs.
- Each desktop has its own bridge network. Docker's default address pools allow
  about 30; raise `default-address-pools` for more.
- **Firewall desktop egress.** Desktops can reach the internet and, by default, the
  host's LAN and cloud metadata address (169.254.169.254). Docker cannot block that.
- Volumes have no size limit. Use filesystem quotas.

The control token protects the daemon from the network, not from the agent: shell
commands run as the same user as the daemon.
