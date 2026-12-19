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
| Setup | `biu login`, `biu logout`, `biu doctor`, `biu --help`, `biu --version` | `/api/account/*`, `/healthz` |

## Configuration

Flags > env > `~/.biu/cli.json` > defaults.

| Setting | Flag | Env | Default |
| --- | --- | --- | --- |
| Host | `--host` | `BIU_HOST_URL`, `BIU_URL` | `http://127.0.0.1:3141` |
| Token | `--token` | `BIU_TOKEN` | — |
| Workspace | `--workspace` | `BIU_WORKSPACE_ID` | host active workspace |

`biu login` writes `~/.biu/cli.json` with mode `0600` (directory `0700`). Override the path with `BIU_CLI_CONFIG`.
HTTP requests send `Authorization: Bearer <token>` and `X-Biu-Workspace-Id`; the `/ws` stream authenticates with a
single-use `wsTicket` from `POST /api/ws-ticket`, falling back to a Bearer header on the upgrade request.

## Editor integration (ACP)

```jsonc
// Zed settings.json
{ "agent_servers": { "BIU": { "command": "biu", "args": ["acp"] } } }
```
