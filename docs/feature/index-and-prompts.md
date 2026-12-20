# Indexes, Diagnostics & Workflow Prompts

Implemented in [src/engine/spec-catalog.ts](../../src/engine/spec-catalog.ts), [src/engine/index-builder.ts](../../src/engine/index-builder.ts), [src/engine/schema-index.ts](../../src/engine/schema-index.ts), [src/engine/spec-diagnostics.ts](../../src/engine/spec-diagnostics.ts), and [src/mcp/server.ts](../../src/mcp/server.ts).

---

## Workspace Catalog (`openapi://specs/catalog{?root}`, `openapi_inspect`)

Reads workspace-relative OpenAPI entry filenames (`openapi.yml`, `openapi.yaml`, `openapi.json`) without parsing file contents. Accepts optional `root` (validated within `--root` when configured).
- Skips symlinks and common build/vendor/cache directories (`node_modules`, `vendor`, `.git`, `dist`, `build`, `storage`, `.next`, `.nuxt`, `.venv`, `target`, `coverage`, etc.).
- Gracefully skips unreadable or transient directories (`EACCES`, `EPERM`, `ENOENT`, `ENOTDIR`, `ELOOP`) and reports `skippedDirCount` + up to 25 sample `skippedDirs` instead of failing the whole scan.

---

## Endpoint Index & Search (`openapi://endpoints/index`, `openapi://endpoints/search`)

- **Lazy vs. Eager Resolution:** Prefer `openapi_inspect({ target: "endpoints" })` and `openapi_inspect({ pointer: "/paths/~1users/get" })` ([lazy-expander.ts](../../src/engine/lazy-expander.ts)) on large specs for $O(\text{endpoints})$ shallow indexing and on-demand single-subtree `$ref` expansion; `openapi://endpoints/*` resources load and validate the full `$ref`-expanded spec snapshot.
- **Fields returned:** `title`, `version`, `openapiVersion`, `specPath`, `totalEndpoints`, `tags`, `endpointsWithErrorContracts`, `endpointsMissingErrorContracts`, `lines`, and `endpoints[]` (each with `method`, `path`, `operationId`, `summary`, `tags`, `deprecated`, effective `security`, `statusCodes`, `errorStatusCodes`, `errorBodies`, `sourceLocation`, and `line`).
- **Context-safe soft cap:** Full `openapi://endpoints/index` enforces a **64 KiB** soft limit and directs agents to `openapi://endpoints/search?limit=20` when exceeded.
- **Search template:** `openapi://endpoints/search{?q,tag,method,pathPrefix,operationId,missingErrorContracts,offset,limit,root,spec_path}` (also exposed via `openapi_inspect` with `target: "endpoints"`) supports case-insensitive substring matching (`q`), exact `tag`/`method`/`operationId`, `pathPrefix`, boolean `missingErrorContracts`, and `nextUri` pagination (`limit` 1–100, default 20).

---

## Component Schema Index & Search (`openapi://schemas/index`, `openapi://schemas/search`)

- Indexes `components.schemas` (OpenAPI 3.x) or `definitions` (Swagger 2.0) with `name`, `type`, `description`, `required`, `properties`, `enumValues`, `sourceLocation`, reverse references (`usedBy`: e.g. `"POST /orders (requestBody)"`), and deduplicated `uniqueEndpoints` (`"POST /orders"`).
- Also lists `unusedSchemas` and enforces the same **64 KiB** soft cap with redirect to `openapi://schemas/search?limit=20`.
- **Search template:** `openapi://schemas/search{?q,usedByPath,unusedOnly,offset,limit,root,spec_path}` (also exposed via `openapi_inspect` with `target: "schemas"`).

---

## Multi-Issue Diagnostics (`openapi://spec/diagnostics{?root,spec_path}`, `openapi_diagnostics`)

Collects up to 200 parse, `$ref`, and contract issues in a single pass without stopping at the first broken `$ref` (still throws `WORKSPACE_NOT_FOUND`, `PATH_TRAVERSAL_DENIED`, or `SPEC_NOT_FOUND`/`SPEC_FILE_NOT_FOUND` when the workspace root or entry file is missing/invalid; the `openapi://spec/diagnostics` resource maps missing entry specs to `status: "spec_not_found"`):
- Entry parse or size-limit failures (`SPEC_PARSE_ERROR`)
- Broken/remote/escaping `$ref`s (`BROKEN_REF`, `REMOTE_REF_DENIED`, `PATH_TRAVERSAL_DENIED`, `REF_PARSE_ERROR`)
- Missing `openapi`/`swagger` version or `info.title`
- Duplicate `operationId` (`DUPLICATE_OPERATION_ID`)
- Path template `{param}` not declared in `in: "path"` parameters (`UNDECLARED_PATH_PARAMETER`, resolving both local `#/...` and external relative `$ref` parameters)
- Referenced `security` scheme missing from `components.securitySchemes` (`UNKNOWN_SECURITY_SCHEME`) or declared scheme never referenced (`UNUSED_SECURITY_SCHEME`, severity `warning`)
- Mutating operations (`POST`, `PUT`, `PATCH`, `DELETE`) omitting `security` when `securitySchemes` are defined (`MUTATING_ENDPOINT_MISSING_SECURITY`, severity `warning`; explicit `security: []` is skipped)
- Operations missing `4xx`/`5xx` contracts (`MISSING_ERROR_CONTRACT`) or error responses without schemas (`ERROR_RESPONSE_MISSING_SCHEMA`, resolving both local and external `$ref` response objects)
- Protected operations (effective `security` non-empty, excluding `security: []`) missing `401`/`403` responses (`AUTH_ENDPOINT_MISSING_401_403`, severity `info`)

---

## Workflow Prompts

1. **`sync-frontend-api`** (`endpoint?`): Read endpoint/schema indexes → inspect merged contract via `helpers.op` → align frontend types, auth, and `4xx`/`5xx` branches.
2. **`audit-error-contracts`** (`endpoint?`): Read `openapi://spec/diagnostics` + `openapi://endpoints/index` → inspect `4xx`/`5xx` schemas → report gaps with `sourceLocation`.
3. **`review-breaking-changes`** (`base_spec_path?`, `target_spec_path?`): Call `openapi_diff` → inspect impacted endpoints/schemas with `helpers.op` / `helpers.schemaRefs` → summarize migration impact.
4. **`generate-test-fixtures`** (`endpoint?`): Read endpoint index → synthesize deterministic `2xx` and `4xx`/`5xx` JSON fixtures via `helpers.example`.

All prompt references to tools, parameters, and resource URIs are verified against live server schemas in [tests/mcp-contract.test.ts](../../tests/mcp-contract.test.ts).
