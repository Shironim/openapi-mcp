# openapi-mcp

> **Local Code Mode OpenAPI server, CLI, and contract engine for AI coding agents and CI.**

[![npm version](https://img.shields.io/npm/v/@dimassetoid/openapi-mcp)](https://www.npmjs.com/package/@dimassetoid/openapi-mcp)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-black?logo=bun)](https://bun.sh)
[![Protocol: Model Context Protocol](https://img.shields.io/badge/Protocol-MCP-green)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

`openapi-mcp` is a local Model Context Protocol (MCP) server, CLI, and reusable TypeScript engine for OpenAPI 3.0/3.1 and Swagger 2.0 specifications. It lets AI coding agents and CI pipelines inspect endpoints, schemas, and contract diffs without loading entire specification files into context.

## Key Capabilities

- **Monorepo & Dynamic Root Discovery (`openapi://specs/catalog`, `openapi_inspect`)** — Scans workspaces for OpenAPI entry files while skipping symlinks, unreadable directories (`EACCES`/`EPERM`), and build or dependency folders (`node_modules`, `vendor`, `dist`, `.git`, etc.). Supports MCP `roots/list` auto-binding (when `--root` is not pinned) plus per-request `?root=`/`root` overrides.
- **Indexed Endpoints & Lazy Subtree Expansion (`openapi_inspect`, `openapi://endpoints/index`, `openapi://endpoints/search`)** — Summarizes HTTP methods, paths, `2xx`/`4xx`/`5xx` status codes, error bodies, auth schemes, deprecation flags, and `{ file, line }` source locations (`openapi_inspect({ target: "endpoints" })` uses $O(\text{endpoints})$ lazy loading via `buildRawEndpointSummary`, while `openapi://endpoints/*` loads the full `$ref`-validated snapshot), plus lazy single-subtree `$ref` expansion via `openapi_inspect({ pointer: "/paths/~1users/get" })`.
- **Schema Index & Reverse References (`openapi://schemas/index`, `openapi://schemas/search`, `openapi_inspect`)** — Lists `components.schemas` / `definitions` with required fields, properties, `unusedSchemas`, source locations, reverse `usedBy` operation references, and deduplicated `uniqueEndpoints`.
- **Single-Pass Contract Diagnostics (`openapi://spec/diagnostics`, `openapi_diagnostics`, `openapi-mcp check`)** — Reports broken `$ref`s, duplicate `operationId`s, undeclared path parameters (including external `$ref`s), unknown security schemes, unused security schemes (`UNUSED_SECURITY_SCHEME`), missing error contracts, mutating operations without security (`MUTATING_ENDPOINT_MISSING_SECURITY`), and protected operations missing `401`/`403` responses in one pass.
- **Performance & Security Hardening** — Memoizes non-cyclic `$ref` expansion in `spec-loader.ts` (propagating transitive schema usage), redacts secrets (`Bearer`, API keys, private keys) from telemetry error logs, and enforces layer boundaries via ESLint (`import-x/no-restricted-paths`).
- **Sandboxed Query Engine (`openapi_query`)** — Runs read-only JavaScript in QuickJS WASM against frozen `spec` and built-in `helpers` (`helpers.op`, `helpers.example`, `helpers.schemaRefs`, `helpers.meta`).
- **Semantic Contract Diff (`openapi_diff`, `openapi-mcp diff`)** — Compares two local specifications and classifies changes into `breaking` and `nonBreaking`, preserving all `breaking` findings even when `nonBreaking` exceeds the default `16 KiB` budget (via graceful compaction or `include_non_breaking: false`).
- **MCP Prompts & Agent Skill** — Ships four guided prompts (`sync-frontend-api`, `audit-error-contracts`, `review-breaking-changes`, `generate-test-fixtures`) and a portable Agent Skill at [skills/use-openapi-mcp/SKILL.md](skills/use-openapi-mcp/SKILL.md).

## Installation

### Standalone Binary (Recommended)

Install precompiled single-file binaries for Linux, macOS, or Windows with SHA-256 verification (no Node.js or Bun required):

**Linux & macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.ps1 | iex
```

You can also download archives directly from [GitHub Releases](https://github.com/Shironim/openapi-mcp/releases) (`openapi-mcp-linux-x64`, `openapi-mcp-linux-arm64`, `openapi-mcp-darwin-x64`, `openapi-mcp-darwin-arm64`, `openapi-mcp-windows-x64.exe`, and `checksums.txt`).

### Via npm or Bun

Requires Node.js `>=18.20.0` or Bun `>=1.4.3`:

```sh
npm install -g @dimassetoid/openapi-mcp
# or
bun add -g @dimassetoid/openapi-mcp
```

Or run without global installation:

```sh
npx @dimassetoid/openapi-mcp serve
# or
bunx @dimassetoid/openapi-mcp serve
```

## Quick Start

### MCP Client Setup (4 Supported Harnesses)

Only **Antigravity**, **Claude Code**, **Codex**, and **OpenCode** are supported. Omit `--root` to auto-bind via MCP `roots/list` (or pass `root` per call), or pin `--root` to enforce a workspace boundary:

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

Install the portable Agent Skill into `.agents/skills/use-openapi-mcp/SKILL.md` so all harnesses can discover it globally:

```sh
mkdir -p .agents/skills/use-openapi-mcp && cp skills/use-openapi-mcp/SKILL.md .agents/skills/use-openapi-mcp/SKILL.md
```

Verify the installation and ask your agent:

```sh
openapi-mcp check --root /path/to/repo
```

> Which endpoint creates an order, what does its `422` validation schema look like, and what is a valid example payload?

### CLI Quick Reference

```sh
openapi-mcp serve [--root <dir>] [--spec <path>]
openapi-mcp check --root . --spec openapi.yml --strict
openapi-mcp diff openapi.yml openapi-v2.yml --fail-on-breaking
openapi-mcp stats [--root <dir>] [--days <N>] [--json]
openapi-mcp update [version] [--check] [--json]
```

See [Getting Started & CLI Reference](docs/feature/getting-started.md#cli-reference) for the full option table (`--json`, `-h`/`--help`, `-v`/`--version`) and monorepo setup.

## Documentation

- [Feature Overview & Architecture](docs/feature/README.md)
- [Getting Started, MCP Setup & CLI Reference](docs/feature/getting-started.md)
- [Specification Loader, `$ref` Resolution & Source Mapping](docs/feature/spec-loader.md)
- [Indexes, Diagnostics & Workflow Prompts](docs/feature/index-and-prompts.md)
- [Code Mode Query (`openapi_query`), Diagnostics, Inspect & Semantic Diff (`openapi_diff`)](docs/feature/openapi-query.md)
- [Agent Skill Playbook (`use-openapi-mcp`)](skills/use-openapi-mcp/SKILL.md)

## Development

Run the local verification suite (see [Getting Started](docs/feature/getting-started.md#development--verification) for all packaging and binary targets):

```sh
bun install && bun run lint && bun run typecheck && bun test && bun run build
```

## License

[MIT](LICENSE)
