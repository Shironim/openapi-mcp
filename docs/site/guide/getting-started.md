---
title: Installation & CLI
description: Install OpenAPI MCP via standalone binary (default) or Bun/npm, connect an MCP client, and run CLI checks in CI.
badge: Guide
---

OpenAPI MCP ships precompiled **standalone binaries** (default, zero runtime dependency) and is also published on npm as `@dimassetoid/openapi-mcp` (requires Node.js `>= 18.20.0` or Bun `>= 1.4.3`).

## Install as a Standalone Binary (Default)

**Linux & macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.ps1 | iex
```

Both installers verify SHA-256 checksums against `checksums.txt` and support optional environment variables:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `OPENAPI_MCP_VERSION` | Specific release tag to install (e.g. `v0.2.2`). | Latest GitHub release |
| `OPENAPI_MCP_INSTALL_DIR` | Target binary directory. | `/usr/local/bin` (if writable) or `~/.local/bin` on Unix; `%LOCALAPPDATA%\Programs\openapi-mcp` on Windows |
| `OPENAPI_MCP_REPO` | GitHub repository slug. | `Shironim/openapi-mcp` |

## Install via Bun or npm

```bash
bun add -g @dimassetoid/openapi-mcp
# or
npm install -g @dimassetoid/openapi-mcp
```

To run without installing globally:

```bash
bunx @dimassetoid/openapi-mcp serve
# or
npx @dimassetoid/openapi-mcp serve
```

## Connect to an MCP Client

Add `openapi-mcp` to your supported MCP harness (**Antigravity** `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/mcp_config.json`, or `~/.gemini/antigravity-cli/mcp_config.json`, **Claude Code** `.mcp.json`, **Codex** `.codex/config.toml`, or **OpenCode** `opencode.json`):

```json
{
  "mcpServers": {
    "openapi-mcp": {
      "command": "openapi-mcp",
      "args": ["serve"]
    }
  }
}
```

**Codex (`.codex/config.toml`):**

```toml
[mcp_servers.openapi-mcp]
command = "openapi-mcp"
args = ["serve"]
```

**OpenCode (`opencode.json`):**

```json
{
  "mcp": {
    "openapi-mcp": {
      "type": "local",
      "command": ["openapi-mcp", "serve"]
    }
  }
}
```

When `--root` is omitted and your MCP client advertises the `roots` capability (`roots/list` and `notifications/roots/list_changed`), `openapi-mcp` automatically binds its default workspace root to the client's first local `file://` root (bounded by a `2,000 ms` `roots/list` timeout, falling back to `process.cwd()`). To enforce a strict workspace boundary or pin a default spec, pass `--root` and `--spec` (both `--flag value` and `--flag=value` syntax are accepted):

```json
{
  "mcpServers": {
    "openapi-mcp": {
      "command": "openapi-mcp",
      "args": ["serve", "--root=/path/to/repo", "--spec=api/openapi.yml"]
    }
  }
}
```

### Single Spec vs. Monorepo

- **Single spec**: If your spec lives at the workspace root, `api/`, or `docs/` as `openapi.yml`, `openapi.yaml`, or `openapi.json`, OpenAPI MCP detects it automatically. You can also pin a path with `--spec api/openapi.yml`.
- **Multiple specs**: In a monorepo, omit `--spec` and let agents read `openapi://specs/catalog` or call `openapi_inspect({ target: "catalog", root })`, then pass `root` and `spec_path` consistently on individual tool or resource requests.

> **CI coverage:** `--fail-on-breaking` exits `1` when the diff detects a breaking change. Exit `0` is not proof of full semantic compatibility for keywords the structural diff does not cover (such as `additionalProperties` or custom vendor extensions). Use this alongside contract tests or another compatibility check. See [diff coverage limits](/docs/tools/query-and-diff#coverage-limits).

## CLI Reference (Local & CI)

Use the CLI directly in terminals, pre-commit hooks, or CI pipelines:

```bash
# Fail on validation errors or warnings
openapi-mcp check --root . --spec openapi.yml --strict

# Fail if the diff reports a breaking change
openapi-mcp diff openapi.yml openapi-v2.yml --fail-on-breaking

# Inspect persisted MCP telemetry and context savings over the last 7 days
openapi-mcp stats --root . --days=7

# Check for or install updates
openapi-mcp update --check
```

| Command | Description |
| :--- | :--- |
| `openapi-mcp serve [--root <dir>] [--spec <path>]` | Start the MCP server over `stdio` (drains in-flight JSON-RPC responses for up to `5,000 ms` on `stdin` end/close). Running `openapi-mcp` with no arguments when `stdin` is piped (non-TTY) also auto-starts `serve`. |
| `openapi-mcp check [--root <dir>] [--spec <path>] [--strict] [--json]` | Validate a spec; exits `1` on errors (or on warnings when `--strict` is set). |
| `openapi-mcp diff <base> <target> [--root <dir>] [--fail-on-breaking] [--json]` | Compare two local specs; exits `1` when `--fail-on-breaking` is set and a breaking change is detected. |
| `openapi-mcp stats [--root <dir>] [--days <n>] [--json]` | Show persisted MCP tool call metrics, latency percentiles, and context savings (`--days` requires a positive number; reads `OPENAPI_MCP_LOG_PATH`, `.openapi-mcp/openapi.log`, or `~/.openapi-mcp/openapi.log`). |
| `openapi-mcp update [version] [--check] [--json]` | Self-update to the latest (or specified) version via GitHub Releases with SHA-256 verification, fetch/body timeouts, and Windows `.old` rollback on rename failure (standalone binaries), or `npm`/`bun` global update. |
| `openapi-mcp -h \| --help` | Print CLI help to `stderr` (also default when run with no arguments in an interactive TTY). |
| `openapi-mcp -v \| --version` | Print installed version to `stderr`. |

Both `--flag value` and `--flag=value` forms are supported for `--root`, `--spec`, and `--days`. Startup/shutdown logs, `--help`, `--version`, and fatal errors are written to `stderr`, keeping `stdout` clean for MCP JSON-RPC frames (`serve`) and command/JSON output (`check`, `diff`, `stats`, `update`).

## Agent Skill

`openapi-mcp` ships a portable Agent Skill at [`skills/use-openapi-mcp/SKILL.md`](https://github.com/Shironim/openapi-mcp/blob/master/skills/use-openapi-mcp/SKILL.md) (also included in the npm package). Copy it into `.agents/skills/use-openapi-mcp/SKILL.md` or your global agent skills directory to give AI coding agents an intent-to-primitive routing guide covering `openapi_inspect`, `openapi_diagnostics`, `openapi_query` (`helpers.*`), `openapi_diff`, and MCP resource fallbacks.
