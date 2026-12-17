# @earful-dev/cli

The `earful` command-line tool for listing, viewing, and triaging feedback reports through an
Earful triage API.

```sh
npm install -g @earful-dev/cli
```

## Environment variables

| Variable | Description |
|----------|-------------|
| `EARFUL_URL` | Base URL of the triage API (e.g. `https://shop.example/api/triage`) |
| `EARFUL_TOKEN` | Bearer token for authentication |
| `USER` / `USERNAME` | Used as the actor identity for `reopen` |
| `EARFUL_ACTOR` | `earful mcp` only: who decided, on `set_status` (default `agent:mcp`) |
| `EARFUL_SETUP_HINT` | `earful mcp` only: added to the message a tool returns when `EARFUL_URL` or `EARFUL_TOKEN` is missing |

## Commands

### `earful list`

List reports, newest first.

```sh
earful list
earful list --status new --limit 20
earful list --json
```

### `earful show <ref>`

Show a report by its short reference (first 8 hex chars of the UUID).

```sh
earful show a1b2c3d4
earful show a1b2c3d4 --json
```

### `earful file <ref> <n> [-o path]`

Download a report's attached file (1-based index).

```sh
earful file a1b2c3d4 1
earful file a1b2c3d4 1 -o screenshot.png
```

### `earful set-status <ref> <status> [options]`

Record a decision on a report.

```sh
earful set-status a1b2c3d4 in_progress \
  --resolution "draft PR opened" \
  --reason "small and safe" \
  --actor agent:devbox \
  --link pull-request=https://github.com/example/repo/pull/7
```

### `earful reopen <ref> [options]`

Reopen a declined report as the person running the tool.

```sh
earful reopen a1b2c3d4 --reason "worth another look"
```

### `earful mcp`

Serves the triage API as an MCP server on stdio, with the tools `list_reports`, `get_report`,
`get_attachment` (pictures as images) and `set_status`. Add it to any MCP client:

```sh
claude mcp add earful --env EARFUL_URL=… --env EARFUL_TOKEN=… -- npx -y @earful-dev/cli mcp
```

See [docs/agents.md](https://github.com/gowtom-tech/earful/blob/main/docs/agents.md#connect-any-agent-over-mcp-the-quickest-way).

### `earful ui`

Opens a local zero-dependency web triage inbox on `127.0.0.1:4310` (configurable via `--port`).
Proxies API requests and image/video attachments server-side so `EARFUL_TOKEN` is never exposed to
the browser, and enforces same-origin checks on `POST` status updates.

```sh
earful ui --port 4310
```

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/cli/CHANGELOG.md).
