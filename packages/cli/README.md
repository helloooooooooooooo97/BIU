# @biu/cli — `biu`

BIU from the terminal: read and write workspace data, drive BIU agents, and expose them to any editor over ACP.
Pure Node ≥ 20 ESM, only runtime dependency is `ws`.

```bash
npm run build:cli            # optional: bundle to packages/cli/dist (fast startup)
npm link                     # or: node packages/cli/bin/biu.mjs …
biu login --host http://127.0.0.1:3151 --email you@example.com
biu doctor
```

## Commands

| Plane | Command | Host API |
| --- | --- | --- |
| Data | `biu ls [path] [-q text] [-n N] [--offset N] [-t tagId] [--filter json] [--sort f --dir asc\|desc]` | `GET /api/db/list` |
| | `biu stat <path>` | `GET /api/db/stat` |
| | `biu read <path>` | `GET /api/db/read` |
| | `biu content <path> [--set text \| --file f \| --stdin] [--raw]` | `GET/POST /api/db/content` |
| | `biu create <collection> [--title t] [--set k=v]… [--tag id]… [--data json] [--file f \| --stdin]` | `POST /api/db/create` |
| | `biu update <path> [--set k=v]… [--tag id]… [--data json]` | `POST /api/db/update` |
| | `biu delete\|rm <path> [--purge]` | `POST /api/db/delete` |
| | `biu action <path> <action> [--set k=v]… [--data json]` | `POST /api/db/action` |
| Agent | `biu agents` | `GET /api/agents` |
| | `biu -p "<prompt>" [-a id \| -c] [-m model] [-o text\|json\|stream-json]` | `POST /api/agents`, `POST /api/agents/:id/messages` + `/ws` |
| | `biu attach [agentId]` (`/status` `/compact` `/clear` `/new` `/agents` `/switch` `/cancel` `/exit`) | `GET /api/agents/:id` + `/ws` |
| | `biu` — TTY → `attach`, piped stdin → `-p` | |
| Protocol | `biu acp` — ACP JSON-RPC 2.0 over stdio (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/set_model`) | HTTP + `/ws` |
| Setup | `biu login [--profile name]`, `biu logout [--profile name]`, `biu profiles`, `biu use <profile> \| --auto`, `biu doctor`, `biu --help`, `biu --version` | `/api/account/*`, `/healthz` |

## Configuration

Resolved per key: flags > env > saved profile in `~/.biu/cli.json` > running BIU desktop app
(`~/.biu/desktop-runtime.json`, host only) > defaults.

| Setting | Flag | Env | Default |
| --- | --- | --- | --- |
| Host | `--host` | `BIU_HOST_URL`, `BIU_URL` | desktop runtime, else `http://127.0.0.1:3141` |
| Token | `--token` | `BIU_TOKEN` | — |
| Workspace | `--workspace` | `BIU_WORKSPACE_ID` | host active workspace |
| Profile | `--profile` | `BIU_CLI_PROFILE` | `activeProfile` in `cli.json` |

`biu doctor` prints where each value came from (`flag`, `env`, `file`, `desktop-runtime`, `default`).

### Profiles

```bash
biu login --host http://127.0.0.1:3141 --email you@example.com   # saved as profile "local"
biu login --host https://biu.example.com --email you@example.com # saved as "biu.example.com"
biu login --host https://biu.example.com --token - --profile cloud
biu profiles             # * marks the active profile; tokens are masked; shows the live desktop host
biu use cloud            # switch the active profile
biu use --auto           # no active profile: follow the running desktop app (alias: biu use auto)
biu use local            # the "local" profile (created empty if missing → follows the desktop app)
biu --profile local ls /pages   # one-off override for a single command
biu logout --profile cloud      # drops only that profile's token
```

`~/.biu/cli.json` stores `{ activeProfile, profiles: { <name>: { host, token, workspaceId, account } } }` with mode
`0600` (directory `0700`); override the path with `BIU_CLI_CONFIG`. Legacy flat `{ host, token, workspaceId }` files
keep working and are migrated on the next write; the active profile is also mirrored as top-level fields so older
`biu` builds can still read the file. A saved token is only ever sent to the host it was saved for: `--host` /
`BIU_HOST_URL` pointing elsewhere picks the profile saved for that host (or no token at all).

### Desktop auto-discovery and the built-in terminal

The BIU desktop app writes `~/.biu/desktop-runtime.json` (`{ pid, host, port, updatedAt }`, mode `0600`, no token)
when its local host is ready and removes it on shutdown; cloud deployments never write it. `biu` only trusts the
file while `pid` is alive. Override the path with `BIU_CLI_RUNTIME_FILE`.

Terminals opened inside BIU get `BIU_HOST_URL`, `BIU_TOKEN` and `BIU_WORKSPACE_ID` for the workspace you are looking
at — the local desktop host and your session, or the linked cloud origin and cloud session for a cloud workspace —
so `biu` works there with zero setup. These values live only in that terminal's environment.

HTTP requests send `Authorization: Bearer <token>` and `X-Biu-Workspace-Id`; the `/ws` stream authenticates with a
single-use `wsTicket` from `POST /api/ws-ticket`, falling back to a Bearer header on the upgrade request.

## Editor integration (ACP)

```jsonc
// Zed settings.json
{ "agent_servers": { "BIU": { "command": "biu", "args": ["acp"] } } }
```
