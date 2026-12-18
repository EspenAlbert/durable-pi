# Device operations

Every device in the repo's `dpi-network.yaml` runs `apps/dpi-backend`, the durable pi device server. Clients (the playground hub, `dpi-tui`, curl) connect with a **URL and bearer token**. This cookbook covers operating those devices.

## The one rule

**Device facts live only in the YAML.** No code or recipe names a machine. The ops CLI reads the id from `dpi-network.yaml` and runs the driver for its `kind`.

## Mental model

```
dpi-network.yaml  ──►  just net <verb> <id>  ──►  apps/dpi-sdk/scripts/net.ts  ──►  driver for kind
                                                                          local | ssh | url
```

- **Device facts live only in the YAML** (ssh target, service, url, start_dirs). No code or recipe names a machine.
- **Tokens never live in the YAML or git.** Each device generates `DPI_TOKEN` in `<home_dir>/backend.env` (mode 0600). `just net register <id>` copies it into `~/.dpi/network.sqlite` on the operator machine.
- **Code and data are separate.** Code is rsynced to `<code_dir>/apps/{dpi-backend,dpi-sdk}`. Data, env and logs live in `<home_dir>` (`backend/`, `backend.env`, `backend.log`). Deploys only create `home_dir` (mode 700) and never change what is inside it.

## Verbs

| Verb | local | ssh | url |
|---|---|---|---|
| `just net up <id>` | env + register (+ service and wait online if set) | provision → deploy → env → service → register → wait online | register (`--token` or `token_env`) → wait online |
| `just net step provision <id>` | | nvm + node `<node>` | |
| `just net step deploy <id>` | | rsync + `npm ci` | |
| `just net step env <id>` | writes backend.env | same over ssh (`env_keys` piped from `.env` on stdin) | |
| `just net step service <id>` | optional launchd/systemd | LaunchAgent `dev.dpi.backend` or systemd `dpi-backend` | |
| `just net register <id>` | reads local token | reads token over ssh | `--token <t>` or `token_env` |
| `just net restart/down/logs <id>` | if service | launchctl / systemctl, `tail backend.log` | |
| `just net rotate <id>` | new token, re-register | new token, restart, re-register | |
| `just net status [id]` | probe | probe | probe |
| `just net probe <id>` | `/healthz` 200, `/v1/device` 401 without a token | same | same |

## ssh devices (Mac minis, Linux boxes)

The same verbs apply. macOS hosts use a LaunchAgent (`~/Library/LaunchAgents/dev.dpi.backend.plist`), so the backend runs in the logged-in GUI session and needs auto-login to survive reboots. If agents work under `~/Documents`, grant the pinned node binary Full Disk Access (macOS privacy), or keep `start_dirs` outside `~/Documents` as the default `~/dpi-work` does.

Linux hosts use a systemd unit (`/etc/systemd/system/dpi-backend.service`) and need passwordless `sudo -n`. The unit binds `DPI_HOST`, which the YAML defaults to `0.0.0.0` for `ssh` devices so other machines can reach the backend.

## url devices

A `url` device is a backend someone else runs. `just net register <id> --token <t>` (or `token_env`) stores the token in the registry, and `just net up <id>` waits for the device to answer. Nothing is deployed.

## Adding a device

1. Add an entry to `dpi-network.yaml` (gitignored; created from `dpi-network.example.yaml`, whose commented `ssh` entry is the template).
2. `just net up <id>`.
3. `just net status`. The hub (`just hub start`) and `just tui attach <id>` pick it up automatically.

## Debug

```bash
just net logs <id> 200                                        # tail the device's backend.log
ssh me@my-mac-mini.local 'systemctl status dpi-backend --no-pager | head -20'
ssh me@my-mac-mini.local 'curl -s localhost:4780/healthz'     # bypass the network
```

| Symptom | Cause | Fix |
|---|---|---|
| `unauthorized` in `just net status` | the registry token is stale | `just net register <id>` |
| `mismatch` in the web UI | the URL now answers with a different device uid | confirm, then `just net register <id>` (it forgets the old uid) |
| `npm ci` fails on the device | Node missing or wrong major | `just net step provision <id>` |
| the device is unreachable over ssh | ssh needs a password, or the host key changed | use passwordless ssh; check `ssh <target>` by hand |
| the service never starts | `sudo -n` is not allowed, or `DPI_HOME` is wrong | `ssh <target> 'sudo -n systemctl status dpi-backend --no-pager'` |
