---
title: Indexes, Diagnostics & Prompts
description: MCP resources for discovering specs, searching endpoints and schemas, running diagnostics, and guided agent prompts.
badge: MCP
---

Before calling `openapi_query`, AI agents can read compact MCP resources (or call `openapi_inspect` / `openapi_diagnostics`) to locate the right spec, endpoint, or schema without guessing paths or loading raw files.

## Recommended Agent Workflow

1. **Discover** — Read `openapi://specs/catalog` (or call `openapi_inspect({ target: "catalog", root })`) in multi-spec repositories to find available entry files.
2. **Search or Index** — Read `openapi://endpoints/index` or `openapi://schemas/index` (or use the paginated `/search` templates or `openapi_inspect` for large specs).
3. **Expand or Query** — Lazily expand a single operation or schema with `openapi_inspect({ pointer: "/paths/~1users/get" })`, or run `openapi_query` with `helpers.op`, `helpers.example`, `helpers.schemaRefs`, or `helpers.meta` on the exact target.

## MCP Resources & Templates

Every resource template accepts `root` (validated within `--root` when configured) and `spec_path` (except `catalog`, which accepts `root`). Clients that only expose `resources/list` (and not `resources/templates/list`) can pass query parameters directly to `read_resource`, or use the `openapi_inspect` and `openapi_diagnostics` tools.

| Resource / Template URI | Purpose & Returned Fields |
| :--- | :--- |
| `openapi://specs/catalog{?root}` | Lists conventional OpenAPI entry filenames (`openapi.yml`, `openapi.yaml`, `openapi.json`) while skipping `node_modules`, `vendor`, `.git`, build folders, symlinks, and unreadable/transient directories (`EACCES`, `EPERM`, `ENOENT`, `ENOTDIR`, `ELOOP`). Reports `rootDir`, `specPaths`, plus `skippedDirCount` and up to `25` sample `skippedDirs` when directories are skipped. |
| `openapi://endpoints/index{?root,spec_path}` | Compact endpoint summary (`64 KiB` soft cap) returning `title`, `version`, `openapiVersion`, `specPath`, `totalEndpoints`, `tags`, `endpointsWithErrorContracts`, `endpointsMissingErrorContracts`, `lines`, and `endpoints[]` (with `method`, `path`, `operationId`, `summary`, `tags`, `deprecated`, effective `security`, `statusCodes`, `errorStatusCodes`, `errorBodies`, `sourceLocation`, and `line`). |
| `openapi://endpoints/search{?q,tag,method,pathPrefix,operationId,missingErrorContracts,offset,limit,root,spec_path}` | Filtered, paginated endpoint search (`limit` `1`–`100`, default `20`; returns `endpoints`, `totalMatches`, and `nextUri`). |
| `openapi://schemas/index{?root,spec_path}` | Summary of `components.schemas` / `definitions` (`64 KiB` soft cap) with `totalSchemas`, `unusedSchemas`, and `schemas[]` (`name`, `type`, `description`, `required`, up to `40` `properties` + `totalProperties`, up to `20` `enumValues`, `sourceLocation`, reverse `usedBy` references, and deduplicated `uniqueEndpoints`). |
| `openapi://schemas/search{?q,usedByPath,unusedOnly,offset,limit,root,spec_path}` | Filtered, paginated schema search (`limit` `1`–`100`, default `20`; returns `schemas`, `totalMatches`, and `nextUri`). |
| `openapi://spec/diagnostics{?root,spec_path}` | Single-pass spec validation scanning external `$ref` files and split `pathItems`, collecting up to `200` issues while preserving fatal errors under warning caps (`1 MiB` response cap). |

### Missing Entry Spec Behavior

When no entry specification exists at the resolved workspace root or `spec_path`, reading `openapi://endpoints/*`, `openapi://schemas/*`, or `openapi://spec/diagnostics` returns a structured JSON payload instead of throwing:

```json
{
  "status": "spec_not_found",
  "workspaceRoot": "/path/to/repo",
  "checkedCandidates": ["openapi.yml", "openapi.yaml", "openapi.json", "api/openapi.yml", "..."],
  "hint": "Pass ?root=<repo_dir>&spec_path=<path>, read openapi://specs/catalog?root=<repo_dir>, or call openapi_inspect / openapi_diagnostics."
}
```

## Diagnostic Checks

Reading `openapi://spec/diagnostics` (or calling `openapi_diagnostics` / running `openapi-mcp check`) catches structural and contract issues in a single pass:

| Check | Code(s) | Severity | What it catches |
| :--- | :--- | :--- | :--- |
| **Entry or ref parse failure** | `SPEC_PARSE_ERROR`, `REF_PARSE_ERROR` | `error` | Invalid YAML/JSON syntax, non-object root, or size/file limit exceeded. |
| **Missing version / title** | `MISSING_OPENAPI_VERSION` / `MISSING_INFO_TITLE` | `error` / `warning` | Missing `openapi` / `swagger` version field or empty `info.title`. |
| **Broken or unsafe `$ref`** | `BROKEN_REF`, `REMOTE_REF_DENIED`, `PATH_TRAVERSAL_DENIED` | `error` | Missing local targets, unresolved JSON Pointers, remote URLs, or `$ref` paths escaping the workspace root. |
| **Duplicate operation IDs** | `DUPLICATE_OPERATION_ID` | `error` | Two or more operations sharing the same `operationId`. |
| **Undeclared path params** | `UNDECLARED_PATH_PARAMETER` | `error` | A `{param}` segment in a path template missing from `in: "path"` parameters. |
| **Unknown / unused security** | `UNKNOWN_SECURITY_SCHEME`, `UNUSED_SECURITY_SCHEME` | `error` / `warning` | Security requirements referencing an undeclared scheme, or declared schemes never referenced anywhere. |
| **Unauthenticated mutating op** | `MUTATING_ENDPOINT_MISSING_SECURITY` | `warning` | `POST`/`PUT`/`PATCH`/`DELETE` operation omitting `security` when `securitySchemes` are defined (explicit `security: []` is skipped). |
| **Missing auth responses** | `AUTH_ENDPOINT_MISSING_401_403` | `info` | Protected operation (non-empty effective `security`) without a `401`, `403`, or `4xx` response. |
| **Missing error contracts** | `MISSING_ERROR_CONTRACT`, `ERROR_RESPONSE_MISSING_SCHEMA` | `warning` | Operations without `4xx`/`5xx` responses, or error responses lacking a body schema. |

## Built-in Workflow Prompts

Four MCP prompts guide AI coding agents through common API tasks:

1. **`sync-frontend-api`** (`endpoint?`) — Align frontend types, auth headers, and `4xx`/`5xx` error handling with the API spec.
2. **`audit-error-contracts`** (`endpoint?`) — Run diagnostics across endpoints and report missing or incomplete error schemas with file and line numbers.
3. **`review-breaking-changes`** (`base_spec_path?`, `target_spec_path?`) — Run `openapi_diff` and inspect affected endpoints and schemas.
4. **`generate-test-fixtures`** (`endpoint?`) — Generate deterministic `2xx` and `4xx`/`5xx` JSON test fixtures using `helpers.example`.
