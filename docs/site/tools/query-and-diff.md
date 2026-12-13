---
title: MCP Tools (Query, Diff, Inspect & Diagnostics)
description: Query OpenAPI specs in QuickJS, compare specs for breaking changes, inspect endpoint/schema indexes, and run contract diagnostics.
badge: Tools
---

OpenAPI MCP exposes four read-only MCP tools (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`):

- `openapi_query` — Execute synchronous JavaScript against the frozen, `$ref`-resolved `spec` and built-in `helpers`.
- `openapi_diff` — Compare two local OpenAPI specs and classify semantic breaking vs. non-breaking changes.
- `openapi_diagnostics` — Run single-pass structural and contract validation (up to `200` issues) with explicit `root` / `spec_path`.
- `openapi_inspect` — Discover workspace OpenAPI files (`catalog`), inspect/search compact endpoint (`O(endpoints)` lazy load) and schema indexes, or lazily expand a single JSON `pointer` subtree.

---

## `openapi_query`

Runs a synchronous JavaScript expression, arrow function, or statement body with `return` inside an isolated **QuickJS WASM** sandbox. Inside the sandbox, you have read-only access to the frozen, `$ref`-resolved `spec` object and frozen `helpers`.

When `spec_path` is omitted and the query succeeds, a second text content block (`Resolved spec: <path>`) is appended so callers see which spec file was selected while `content[0].text` and `structuredContent` remain pure query JSON.

### Common Query Examples

```js
// 1. Inspect an endpoint's merged parameters, request body, responses, and effective security
helpers.op('POST', '/orders')

// 2. Generate deterministic JSON sample payloads for a specific status code (or all statuses)
helpers.example('POST', '/orders', '422')

// 3. Synthesize a sample directly from a schema object
helpers.example(spec.components.schemas.Order, { includeReadOnly: false })

// 4. Find every endpoint that references a shared schema (or omit the arg for the full usage map)
helpers.schemaRefs('ProblemDetails')

// 5. Inspect metadata for the active resolved specification
helpers.meta()

// 6. Run custom filtering directly on the resolved spec
Object.keys(spec.paths ?? {}).filter((p) => p.startsWith('/v2/'))
```

### Built-in Read-Only `helpers`

- **`helpers.op(method, path)`**: Merges path-level and operation-level `parameters` (operation overrides path on matching `in` + `name`), resolves effective `security` (inheriting top-level `spec.security` unless overridden by `op.security`, including `security: []`), and attaches `sourceLocation` (`{ file, line, col }`).
- **`helpers.example(method, path, status?)` and `helpers.example(schema, options?)`**:
  - Operation overload `helpers.example(method, path, status?)`: Builds deterministic `requestBody` (`includeReadOnly: false`, `includeWriteOnly: true`) and `responses` (`includeReadOnly: true`, `includeWriteOnly: false`) samples—preferring `application/json`, then any `*json*` media type, then the first media type. Honors media-level `example` / `examples` before synthesizing from schemas.
  - Schema overload `helpers.example(schema, options?)`: Synthesizes a sample directly from a schema object with optional `{ maxDepth, maxNodes, includeReadOnly, includeWriteOnly }` (defaults `maxDepth: 8`, `maxNodes: 256`, `includeReadOnly: true`, `includeWriteOnly: true`).
  - Field synthesis priority: `example` → `examples[0]` → `const` → `default` → `enum[0]` → `allOf` / `oneOf` / `anyOf` → `format` (`uuid`, `email`, `date-time`, `date`, `time`, `uri`/`url`/`iri`, `ipv4`, `ipv6`, `hostname`, `byte`) → `type`, safely terminating `[Circular: ...]` markers as `null`.
- **`helpers.schemaRefs(schemaName?)`**: Returns `[{ method, path, section }]` for all endpoints referencing `schemaName` (captured prior to `$ref` inlining). When `schemaName` is omitted, returns the entire `schemaUsages` map keyed by schema name.
- **`helpers.meta()`**: Returns `{ specPath, rootDir, title, version, openapiVersion }` for the active loaded specification (or `null` if unavailable).

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `code` | `string` *(required)* | — | Synchronous JS expression or function body (`1`–`16,384` characters, must contain non-whitespace). |
| `spec_path` | `string` | server default / auto-discovered | Relative path to an OpenAPI spec inside the selected workspace. |
| `root` | `string` | server root | Workspace root for this query (must remain within `--root` when configured). |
| `max_bytes` | `integer` | `16384` | Maximum UTF-8 output size (`1`–`1,048,576` bytes / `1 MiB`). |

### Sandbox Limits & Budgets

- **Isolated timeouts**: `2,000 ms` setup cap for parsing and recursively freezing `spec` inside QuickJS, measured independently from the `150 ms` query execution timeout.
- **Memory & stack**: Capped at `64 MiB` guest memory and `512 KiB` stack. Promises/thenables (`SANDBOX_ASYNC_FORBIDDEN`) and host/meta globals such as `process`, `Bun`, `require`, `fetch`, `fs`, `eval`, `Function`, `constructor`, `__proto__`, and `prototype` (`SANDBOX_FORBIDDEN_API`) are rejected.
- **Response budget**: Serialized output is capped at `1 MiB` inside QuickJS (`SANDBOX_LIMIT`) and defaults to `16 KiB` UTF-8 per tool call (`max_bytes`). Oversized tool results return `RESPONSE_BUDGET_EXCEEDED` with `summary` keys and narrowing hints.

---

## `openapi_diff`

Compares two local OpenAPI specs (`base_spec_path` vs. `target_spec_path`) and separates semantic contract changes into `breaking` and `nonBreaking`.

```json
{
  "base_spec_path": "openapi.yml",
  "target_spec_path": "docs/openapi-v2.yml",
  "include_non_breaking": true
}
```

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `base_spec_path` | `string` *(required)* | — | Path to the baseline OpenAPI spec inside the workspace. |
| `target_spec_path` | `string` *(required)* | — | Path to the target/updated OpenAPI spec inside the workspace. |
| `root` | `string` | server root | Workspace root for both specs (must remain within `--root` when configured). |
| `include_non_breaking` | `boolean` | `true` | Set `false` to return `breaking` items and aggregate `nonBreakingSummary` counts only (`nonBreaking: []`, `nonBreakingOmitted: true`). |
| `max_bytes` | `integer` | `16384` | Maximum UTF-8 budget for diff JSON (`1`–`1,048,576` bytes). |

### Output Shape & Compaction

Returns `{ baseSpec?, targetSpec?, hasBreakingChanges, summary, breaking, nonBreaking }`:

- `summary` includes `{ breakingCount, nonBreakingCount, addedEndpoints, removedEndpoints, totalChanges, truncated }`.
- `breaking` and `nonBreaking` are each capped independently at `250` items (`summary.truncated: true` if either bucket exceeds `250`) so large non-breaking volumes never starve breaking detections.
- **Graceful budget compaction**: If `include_non_breaking` is `false`, or if full diff JSON exceeds `max_bytes`, all `breaking` entries are preserved while `nonBreaking` is returned as `[]` alongside `nonBreakingSummary` (counts grouped by change `code`) and either `nonBreakingOmitted: true` or `nonBreakingTruncatedByBudget: true` (with a `hint`).

### Coverage Limits

`hasBreakingChanges: false` means no supported breaking change was detected; it does not prove the contracts are compatible in every runtime scenario. While v0.2.2 covers schema types, enums, validation constraints (`minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`, `exclusiveMinimum`, `exclusiveMaximum`, `pattern`, `format`), and `oneOf`/`anyOf` union branches, uncovered keywords (such as `additionalProperties`, `discriminator` mappings, or custom `x-*` extensions) are not diffed. Use contract tests or an additional compatibility check for constraints the diff does not cover.

### How Changes Are Classified

| Category | Examples |
| :--- | :--- |
| **Breaking** | Removed endpoints (`ENDPOINT_REMOVED`), removed parameters (`PARAMETER_REMOVED`), parameters becoming required (`PARAMETER_BECAME_REQUIRED`), new required parameters (`REQUIRED_PARAMETER_ADDED`), required request bodies (`REQUEST_BODY_BECAME_REQUIRED`), removed request/response media types or response statuses, schema type changes, removed request enum values, added response enum values, tightened request constraints (`REQUEST_CONSTRAINT_TIGHTENED`), relaxed response constraints (`RESPONSE_CONSTRAINT_RELAXED`), removed request `oneOf`/`anyOf` branches (`REQUEST_UNION_BRANCH_REMOVED`), added response `oneOf`/`anyOf` branches (`RESPONSE_UNION_BRANCH_ADDED`), removed request/response properties, optional-to-required request properties, required-to-optional response properties, new required request properties. |
| **Non-breaking** | Added endpoints (`ENDPOINT_ADDED`), newly deprecated endpoints (`ENDPOINT_DEPRECATED`), new optional parameters (`OPTIONAL_PARAMETER_ADDED`), added response status codes (`RESPONSE_STATUS_ADDED`), added request media types (`REQUEST_MEDIA_TYPE_ADDED`), relaxed request constraints (`REQUEST_CONSTRAINT_RELAXED`), tightened response constraints (`RESPONSE_CONSTRAINT_TIGHTENED`), new optional request properties (`REQUEST_OPTIONAL_PROPERTY_ADDED`), new response properties (`RESPONSE_PROPERTY_ADDED`). |

---

## `openapi_diagnostics`

Runs a non-throwing, single-pass structural and contract quality check on a local OpenAPI spec—supporting explicit `root` and `spec_path` overrides for MCP clients that do not expose resource templates.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `root` | `string` | server root | Workspace root directory (must remain within `--root` when configured). |
| `spec_path` | `string` | server default / auto-discovered | Relative path to the OpenAPI spec inside the selected workspace. |
| `max_bytes` | `integer` | `16384` | Maximum UTF-8 budget for diagnostics JSON (`1`–`1,048,576` bytes). |

### Output Shape

Returns `{ valid, specPath, summary, issues }`:

- `valid`: `true` when `summary.errors === 0`.
- `summary`: `{ errors, warnings, info, totalIssues, truncated }`.
- `issues`: Up to `200` items (`truncated: true` if exceeded, preserving fatal errors under warning caps), each with `{ severity, code, message, pointer?, location? }`.
- **Graceful budget compaction**: When the diagnostics JSON exceeds `max_bytes`, `openapi_diagnostics` returns `{ ...report, truncatedByBudget: true, totalIssues, groupedIssues, issues: report.issues.slice(0, 15), hint }` so large specs remain readable within the default `16 KiB` budget.

### Diagnostic Codes

| Code | Severity | What it catches |
| :--- | :--- | :--- |
| `SPEC_PARSE_ERROR` | `error` | Entry YAML/JSON syntax error, non-object root document, or entry file exceeding size/file limits. |
| `MISSING_OPENAPI_VERSION` | `error` | Document declares neither `openapi` (`3.x`) nor `swagger` (`"2.0"`). |
| `MISSING_INFO_TITLE` | `warning` | Document lacks a non-empty `info.title`. |
| `REF_PARSE_ERROR` | `error` | External `$ref` target file failed to parse or exceeded file/byte limits. |
| `REMOTE_REF_DENIED` | `error` | `$ref` uses a remote URL scheme (`http://`, `https://`, etc.) instead of a local file. |
| `PATH_TRAVERSAL_DENIED` | `error` | `$ref` target escapes the configured workspace root. |
| `BROKEN_REF` | `error` | Local `$ref` target file does not exist or its JSON Pointer fragment cannot be resolved. |
| `UNKNOWN_SECURITY_SCHEME` | `error` | Global or operation `security` references a scheme missing from `components.securitySchemes` (or `securityDefinitions`). |
| `DUPLICATE_OPERATION_ID` | `error` | Two or more operations share the same `operationId`. |
| `UNDECLARED_PATH_PARAMETER` | `error` | A `{param}` segment in a path template is not declared in path-level or operation-level `in: "path"` parameters (resolves local and external `$ref`s). |
| `AUTH_ENDPOINT_MISSING_401_403` | `info` | Protected operation (non-empty effective `security`, excluding `security: []`) lacks a `401`, `403`, or `4xx` response. |
| `MISSING_ERROR_CONTRACT` | `warning` | Operation declares no `4xx`/`5xx` error responses. |
| `ERROR_RESPONSE_MISSING_SCHEMA` | `warning` | Declared `4xx`/`5xx` error response has no body schema (resolves local and external `$ref` response objects). |

---

## `openapi_inspect`

Discovers workspace OpenAPI files (`catalog`), queries compact endpoint ($O(\text{endpoints})$ lazy load) and schema indexes with explicit `root`, `spec_path`, filters, and pagination, or lazily expands a single JSON Pointer subtree (`pointer`).

### Parameters

| Parameter | Type | Target(s) | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | `'catalog' \| 'endpoints' \| 'schemas'` | all | `'endpoints'` | Inspection mode: workspace spec catalog, endpoint index/search, or component schema index/search. |
| `pointer` | `string` | `endpoints`, `schemas` | — | Optional JSON Pointer (e.g. `"/paths/~1users/get"` or `"/components/schemas/Order"`) for lazy single-subtree `$ref` expansion (disallowed with `target: "catalog"`). |
| `root` | `string` | all | server root | Workspace root directory (must remain within `--root` when configured). |
| `spec_path` | `string` | `endpoints`, `schemas` | server default / auto-discovered | Relative path to a specific OpenAPI spec inside the workspace. |
| `q` | `string` | `endpoints`, `schemas` | — | Case-insensitive substring filter across method/path/summary/operationId/tags (`endpoints`) or name/type/description/properties/required (`schemas`). |
| `tag` | `string` | `endpoints` | — | Exact tag filter (case-insensitive). |
| `method` | `string` | `endpoints` | — | HTTP method filter (e.g. `GET`, `POST`). |
| `pathPrefix` | `string` | `endpoints` | — | Path prefix filter (e.g. `/v2/`). |
| `operationId` | `string` | `endpoints` | — | Exact `operationId` filter (case-insensitive). |
| `missingErrorContracts` | `boolean` | `endpoints` | — | Filter endpoints missing (`true`) or having (`false`) `4xx`/`5xx` responses. |
| `usedByPath` | `string` | `schemas` | — | Filter schemas used by endpoints whose usage entry matches this path substring. |
| `unusedOnly` | `boolean` | `schemas` | — | Filter schemas with zero (`true`) or `>= 1` (`false`) endpoint usages. |
| `offset` | `integer` | `endpoints`, `schemas` | `0` | Pagination offset (`>= 0`). |
| `limit` | `integer` | `endpoints`, `schemas` | `20` when paginated | Maximum items per page (`1`–`100`). |
| `max_bytes` | `integer` | all | `16384` | Maximum UTF-8 byte budget (`1`–`1,048,576` bytes). |

### Output Shapes

- **`target: "catalog"`**: Returns `{ rootDir, specPaths, skippedDirCount?, skippedDirs? }`. Unreadable or transient directories (`EACCES`, `EPERM`, `ENOENT`, `ENOTDIR`, `ELOOP`) are skipped and sampled in `skippedDirs` (up to `25`) instead of aborting the scan.
- **`pointer` (lazy subtree expansion)**: Returns `{ specPath, pointer, nodeVisits, fromCache, value }` with only the targeted subtree `$ref`-resolved.
- **`target: "endpoints"`**:
  - Uses $O(\text{endpoints})$ lazy loading (`buildRawEndpointSummary`) without resolving the entire spec.
  - When unfiltered and unpaginated (and within `max_bytes`): returns `{ specPath, title, version, openapiVersion, totalEndpoints, tags, endpointsWithErrorContracts, endpointsMissingErrorContracts, lines, endpoints }`.
  - When filtered, paginated, or exceeding `max_bytes` (auto-fallback to `limit: 20` with `truncatedByBudget: true` and `hint`): returns `{ specPath, title, version, openapiVersion, totalEndpoints, tags, endpointsWithErrorContracts, endpointsMissingErrorContractsCount, endpointsMissingErrorContracts?, offset, limit, totalMatches, hasMore, truncatedByBudget?, hint?, endpoints }`.
- **`target: "schemas"`**:
  - When unfiltered and unpaginated (and within `max_bytes`): returns `{ specPath, title, version, openapiVersion, totalSchemas, unusedSchemas, schemas }`.
  - When filtered, paginated, or exceeding `max_bytes` (auto-fallback to `limit: 20` with `truncatedByBudget: true` and `hint`): returns `{ specPath, title, version, openapiVersion, totalSchemas, unusedSchemas, offset, limit, totalMatches, hasMore, truncatedByBudget?, hint?, schemas }`.
