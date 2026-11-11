# @earful/cli

The `earful` command-line tool for listing, viewing, and triaging feedback reports through an
Earful triage API.

```sh
npm install -g @earful/cli
```

## Environment variables

| Variable | Description |
|----------|-------------|
| `EARFUL_URL` | Base URL of the triage API (e.g. `https://shop.example/api/triage`) |
| `EARFUL_TOKEN` | Bearer token for authentication |
| `USER` / `USERNAME` | Used as the actor identity for `reopen` |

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
