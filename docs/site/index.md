---
title: Introduction
description: Local OpenAPI MCP server, CLI, and reusable TypeScript engine for AI coding agents and CI pipelines.
badge: v0.2.1
---

**OpenAPI MCP** (`@dimassetoid/openapi-mcp`) is a local MCP server, CLI, and TypeScript engine for OpenAPI 3.0, OpenAPI 3.1, and Swagger 2.0 specifications.

Instead of pasting thousands of lines of YAML or JSON into an AI prompt, agents inspect compact indexes, run sandboxed queries against resolved schemas, and compare API versions locally.

## Why OpenAPI MCP Exists

Working with API specifications in AI-assisted workflows usually breaks down in three ways:

1. **Context overflow** — Loading an entire `openapi.yml` file into a prompt consumes thousands of tokens just to check one endpoint or error response.
2. **Scattered `$ref` files** — Multi-file specs split parameters, request bodies, and shared schemas across directories, making plain text search unreliable.
3. **Silent breaking changes** — Removing an enum value, changing a field from optional to required, or dropping a status code is easy to miss during code review.

OpenAPI MCP keeps the full specification local and exposes only the exact contract, sample payload, or diff the agent or CI check asks for.

## How It Works

OpenAPI MCP provides four complementary surfaces built on a single TypeScript engine:

| Surface | What it gives you |
| :--- | :--- |
| **MCP Resources** | Compact, paginated indexes and templates for workspace specs (`openapi://specs/catalog`), endpoints (`openapi://endpoints/index`, `openapi://endpoints/search`), schemas (`openapi://schemas/index`, `openapi://schemas/search`), and single-pass diagnostics (`openapi://spec/diagnostics`). |
| **MCP Tools** | Four read-only tools: `openapi_query` (sandboxed QuickJS queries), `openapi_diff` (breaking-change analysis), `openapi_diagnostics` (multi-issue validation), and `openapi_inspect` (workspace catalog, filtered/paginated indexes, and lazy JSON Pointer subtree expansion). |
| **MCP Prompts & Skill** | Four guided workflows (`sync-frontend-api`, `audit-error-contracts`, `review-breaking-changes`, `generate-test-fixtures`) plus a portable Agent Skill (`skills/use-openapi-mcp/SKILL.md`). |
| **CLI & Engine** | Five CLI commands (`serve`, `check`, `diff`, `stats`, `update`) for local terminals, MCP clients, and CI, plus `@dimassetoid/openapi-mcp/engine`. |

## Supported Specifications

- **OpenAPI 3.1**: Full local `$ref` resolution, sibling keywords alongside `$ref` preserved via `allOf`, and deterministic JSON examples.
- **OpenAPI 3.0**: YAML and JSON parsing with 1-based `{ file, line }` source locations and merged path + operation parameters.
- **Swagger 2.0**: Support for `definitions` schemas, reverse usage tracking, diagnostics, and semantic diffing.
- **Monorepos**: Automatic workspace spec catalog (`openapi://specs/catalog` and `openapi_inspect`) with per-request `root` and `spec_path` selection, plus MCP `roots/list` auto-binding.

## Scope & Limits

OpenAPI MCP performs **read-only local analysis** on your specification files.

- Remote `$ref` URLs (`http://`, `https://`) and paths escaping the workspace root are blocked for security.
- Queries run in an isolated QuickJS WASM sandbox and never make network requests or execute against live API servers.
- Always run your project's own API tests alongside static spec checks.
