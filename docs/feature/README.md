# openapi-mcp: Implemented Features

This directory documents the implemented behavior, MCP contracts, security boundaries, and known limits in this checkout.

`openapi-mcp` separates its reusable OpenAPI engine ([src/engine/](../../src/engine/index.ts)) from the MCP server layer ([src/mcp/server.ts](../../src/mcp/server.ts)) and CLI/stdio entrypoint ([src/index.ts](../../src/index.ts)).

---

## Feature Documents

| Document | Contents |
|---|---|
| [Installation and setup](getting-started.md) | Install the server, connect an MCP client, configure monorepos, and run CLI `check`/`diff`/`stats`/`update` |
| [Spec Loader & `$ref` Resolver](spec-loader.md) | Candidate discovery, single-pass YAML/JSON source mapping, multi-file `$ref`, cycle guards, reverse usage tracking, `realpath` sandboxing, and freshness cache |
| [Code Mode Query, Diagnostics, Inspect & Diff](openapi-query.md) | Tool schemas, `ToolAnnotations`, QuickJS guest isolation, built-in `helpers` (`op`, `example`, `schemaRefs`, `meta`), `openapi_diagnostics`, `openapi_inspect`, timeouts, byte budget, and semantic contract diffing |
| [Indexes, Diagnostics & Prompts](index-and-prompts.md) | Resilient workspace catalog, endpoint/schema indexes, paginated search, multi-issue diagnostics, and workflow prompts |

---

## Architecture Overview

| Layer | Entry / Module | Responsibility |
|---|---|---|
| **Engine (`@dimassetoid/openapi-mcp/engine`)** | [src/engine/index.ts](../../src/engine/index.ts) | Pure OpenAPI parsing & `$ref` expansion (`spec-loader.ts`), lazy pointer expansion & $O(\text{endpoints})$ summary (`lazy-expander.ts`), source mapping (`source-map.ts`), catalog/indexes (`spec-catalog.ts`, `index-builder.ts`, `schema-index.ts`), diagnostics (`spec-diagnostics.ts`), semantic diff (`spec-diff.ts`), example generation (`example-generator.ts`), QuickJS sandbox (`query-sandbox.ts`), and UTF-8 byte budget (`budget.ts`) |
| **MCP Server** | [src/mcp/server.ts](../../src/mcp/server.ts), [resources.ts](../../src/mcp/resources.ts), [prompts.ts](../../src/mcp/prompts.ts) | `roots/list` auto-binding, `?root=` resource validation, tools (`openapi_query`, `openapi_diff`, `openapi_diagnostics`, `openapi_inspect`), and 4 guided prompts |
| **CLI & Stdio** | [src/index.ts](../../src/index.ts) | `serve`, `check`, `diff`, `stats`, `update`, `--help`/`--version` on `stderr`, and graceful stdio shutdown |
| **Agent Skill** | [skills/use-openapi-mcp/SKILL.md](../../skills/use-openapi-mcp/SKILL.md) | Portable routing playbook for AI coding agents |

---

## MCP Primitives Summary

| Primitive | Name / URI | Purpose |
|---|---|---|
| Resource | `openapi://specs/catalog` | Sorted spec paths relative to workspace root (with `skippedDirs` when unreadable dirs are encountered) |
| Resource | `openapi://endpoints/index` | Compact endpoint index with `2xx`/`4xx`/`5xx`, `errorBodies`, `security`, `deprecated`, `tags`, and `sourceLocation` (64 KiB soft cap) |
| Resource | `openapi://schemas/index` | Compact `components.schemas` / `definitions` index with `required`, `properties`, `unusedSchemas`, `sourceLocation`, and `usedBy` (64 KiB soft cap) |
| Resource | `openapi://spec/diagnostics` | Multi-issue single-pass report of broken `$ref`s, duplicate `operationId`s, undeclared path params, unknown security schemes, and missing error contracts |
| Resource templates | `openapi://endpoints/search{?q,tag,method,pathPrefix,operationId,missingErrorContracts,offset,limit,root,spec_path}`<br>`openapi://endpoints/index{?root,spec_path}`<br>`openapi://schemas/search{?q,usedByPath,unusedOnly,offset,limit,root,spec_path}`<br>`openapi://schemas/index{?root,spec_path}`<br>`openapi://spec/diagnostics{?root,spec_path}`<br>`openapi://specs/catalog{?root}` | Filtered pagination, per-request `root` override, and monorepo `spec_path` selection |
| Tool | `openapi_query` | Read-only QuickJS query against frozen `spec` and `helpers` (`op`, `example`, `schemaRefs`, `meta`) |
| Tool | `openapi_diff` | Read-only semantic breaking vs non-breaking diff between `base_spec_path` and `target_spec_path` with graceful compaction |
| Tool | `openapi_diagnostics` | Non-throwing multi-issue contract & `$ref` diagnostics with explicit `root` and `spec_path` |
| Tool | `openapi_inspect` | Tool counterpart for `catalog`, `endpoints` ($O(\text{endpoints})$ lazy load), and `schemas` indexes plus single-`pointer` lazy `$ref` expansion with `root`, `spec_path`, filters, and pagination |
| Prompts | `sync-frontend-api`, `audit-error-contracts`, `review-breaking-changes`, `generate-test-fixtures` | Guided agent workflows verified by anti-prompt-drift tests |

---

## Verification Scope

- Unit tests in [tests/engine.test.ts](../../tests/engine.test.ts) cover circular & multi-file `$ref` resolution, path traversal and symlink rejection, warm-cache invalidation (including deleted `$ref` files), `EACCES`-safe catalog scanning, YAML `sourceLocation` tracking, schema index reverse references, deterministic example generation, multi-issue diagnostics, semantic diffing, QuickJS sandbox isolation, and byte-budget enforcement.
- Protocol & CLI contract tests in [tests/mcp-contract.test.ts](../../tests/mcp-contract.test.ts) cover monorepo selection, `?root=` overrides, `roots/list` negotiation, search pagination, `initialize`, `tools/list` annotations, `resources/list` + `resources/templates/list` + `resources/read`, `prompts/list` + `prompts/get` anti-prompt-drift checks, `openapi_query` + `openapi_diff` + `openapi_diagnostics` + `openapi_inspect` over `InMemoryTransport`, and CLI (`serve`, `check`, `diff`, `--help`, `--version`, `stdio` lifecycle).
- Self-update tests in [tests/self-update.test.ts](../../tests/self-update.test.ts) cover install channel detection (`standalone`, `bun-global`, `npm-global`), release asset/checksum parsing, and verified binary replacement.
- Telemetry tests in [tests/telemetry.test.ts](../../tests/telemetry.test.ts) cover tool-call observability logging, `source_bytes`/context-savings calculation, and `openapi-mcp stats --json`.
