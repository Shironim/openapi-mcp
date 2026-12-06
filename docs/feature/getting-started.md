# Getting Started

## Installation

### Option 1: Standalone Binary (Linux, macOS, Windows)

Install a precompiled single-file executable with automatic SHA-256 checksum verification (no Node.js or Bun runtime required):

**Linux & macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.ps1 | iex
```

Optional environment variables supported by both installers:
- `OPENAPI_MCP_VERSION` — Install a specific release tag (for example `v0.2.0`; defaults to latest).
- `OPENAPI_MCP_INSTALL_DIR` — Override the target installation directory.
- `OPENAPI_MCP_REPO` — Override the GitHub repository slug (defaults to `Shironim/openapi-mcp`).

> **Manual Downloads:** [GitHub Releases](https://github.com/Shironim/openapi-mcp/releases) provides binaries for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, and `windows-x64.exe`, along with `checksums.txt`.

### Option 2: npm or Bun (`@dimassetoid/openapi-mcp`)

Requires Node.js `>=18.20.0` or Bun `>=1.4.3`:

```sh
npm install -g @dimassetoid/openapi-mcp
# or
bun add -g @dimassetoid/openapi-mcp
```

You can also run without a global install via `npx @dimassetoid/openapi-mcp serve` or `bunx @dimassetoid/openapi-mcp serve`.

---

## MCP Client Configuration (4 Supported Harnesses)

Only **Antigravity**, **Claude Code**, **Codex**, and **OpenCode** are supported:

**Antigravity** (`~/.gemini/config/mcp_config.json` / `~/.gemini/antigravity/mcp_config.json` / `~/.gemini/antigravity-cli/mcp_config.json`) & **Claude Code** (`.mcp.json`):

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

**Codex** (`.codex/config.toml`):

```toml
[mcp_servers.openapi-mcp]
command = "openapi-mcp"
args = ["serve"]
```

**OpenCode** (`opencode.json`):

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

Or run directly from source with Bun:

```json
{
  "mcpServers": {
    "openapi-mcp": {
      "command": "bun",
      "args": ["run", "/path/to/openapi-mcp/src/index.ts", "serve"]
    }
  }
}
```

To pin a workspace boundary and default spec file:

```sh
openapi-mcp serve --root /path/to/repo --spec api/openapi.yml
```

When `--root` is not pinned and the MCP client advertises the `roots` capability (`roots/list` and `notifications/roots/list_changed`), `openapi-mcp` automatically binds its default workspace root to the client's first local `file://` root.

Verify the binary and run a quick contract check against a local workspace:

```sh
openapi-mcp --version
openapi-mcp check --root /path/to/repo
```

## Working with Multiple Specs (Monorepos)

Start the server with `--root /path/to/repo` (or pass `root` per request). Read `openapi://specs/catalog` (or call `openapi_inspect({ target: "catalog", root })`) to discover conventional spec paths across projects, then pass `root` and `spec_path` per request:

- **Endpoint index:** `openapi://endpoints/index?spec_path=apps/billing/openapi.yaml` (or `openapi_inspect({ target: "endpoints", spec_path: "apps/billing/openapi.yaml" })`)
- **Endpoint search:** `openapi://endpoints/search?spec_path=apps/billing/openapi.yaml&q=invoice`
- **Diagnostics:** `openapi://spec/diagnostics?spec_path=apps/billing/openapi.yaml` (or `openapi_diagnostics({ spec_path: "apps/billing/openapi.yaml" })`)
- **Query:** `openapi_query({ spec_path: "apps/billing/openapi.yaml", code: "spec.info.title" })`

URI-encode path values when needed. Without `spec_path`, the server uses `--spec` (if configured) or checks conventional filenames (`openapi.yml`, `openapi.yaml`, `openapi.json`) in the workspace root, `api/`, and `docs/`, in that order. Per-request `spec_path` selections do not mutate the server default.

The catalog skips symlinks, `.git`, and `node_modules` (along with other common build/cache directories) and stops with a diagnostic if traversal exceeds 250,000 entries or 1 MiB of output.

---

## CLI Reference

```text
openapi-mcp <command> [options]
```

| Command | Description |
| --- | --- |
| `openapi-mcp serve [--root <dir>] [--spec <path>]` | Start the MCP server over `stdio` |
| `openapi-mcp check [--root <dir>] [--spec <path>] [--strict] [--json]` | Validate an OpenAPI spec and report contract issues (exits `1` on errors, or warnings with `--strict`) |
| `openapi-mcp diff <base> <target> [--root <dir>] [--fail-on-breaking] [--json]` | Compare two local specs for breaking changes (exits `1` on breaking changes with `--fail-on-breaking`) |
| `openapi-mcp stats [--root <dir>] [--days <N>] [--json]` | Summarize persisted MCP telemetry and context savings from `.openapi-mcp/` or `OPENAPI_MCP_LOG_PATH` |
| `openapi-mcp update [version] [--check] [--json]` | Self-update `openapi-mcp` (`standalone` binary, `bun-global`, or `npm-global`) or check release availability |
| `openapi-mcp` (piped stdin) | Auto-start the MCP server over `stdio` |
| `openapi-mcp -h \| --help` | Show help message (written to `stderr`) |
| `openapi-mcp -v \| --version` | Show version number (written to `stderr`) |

Startup/shutdown logs, `--help`, and `--version` are written to `stderr`, keeping `stdout` clean for MCP JSON-RPC frames (`serve`) and command outputs/JSON reports (`check`, `diff`, `stats`, `update`).

---

## Agent Skill

Copy [skills/use-openapi-mcp/SKILL.md](../../skills/use-openapi-mcp/SKILL.md) into `.agents/skills/use-openapi-mcp/SKILL.md` (or your global agent skills directory) to provide AI coding agents with a concise routing guide for MCP resources, `helpers.*`, and `openapi_diff`.

## Inspecting an API Workflow

1. **Select a spec:** In a monorepo, read `openapi://specs/catalog` (optionally `?root=...`) or call `openapi_inspect({ target: "catalog", root })` and pass the chosen `spec_path` to subsequent calls.
2. **Locate an operation:** Read `openapi://endpoints/index`, query `openapi://endpoints/search?q=orders&limit=20`, or call `openapi_inspect({ target: "endpoints", q: "orders", limit: 20 })`.
3. **Inspect the contract:** Expand a single subtree lazily via `openapi_inspect({ pointer: "/paths/~1orders/post" })` or call `openapi_query` with `helpers.op('POST', '/orders')` / `helpers.example('POST', '/orders', '422')` to inspect merged parameters, auth, and response schemas.

Four built-in MCP prompts (`sync-frontend-api`, `audit-error-contracts`, `review-breaking-changes`, and `generate-test-fixtures`) provide step-by-step agent workflows.

---

## Development & Verification

```sh
bun install                  # Install dependencies from bun.lock
bun run typecheck            # Run TypeScript strict type checking (tsc --noEmit)
bun test                     # Run engine unit tests and InMemoryTransport MCP contract tests
bun run build                # Emit npm JavaScript and type declarations to dist/
bun run compile:all          # Build standalone binaries into release/
sh scripts/verify-package.sh # Pack, install, typecheck a TypeScript consumer, and smoke-test stdio
```
