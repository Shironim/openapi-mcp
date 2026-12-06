# Specification Loader

The engine, indexes, search templates, and query sandbox use `loadOpenApiSpec` to select, parse, and resolve an immutable OpenAPI snapshot.

Discovery checks `openapi.yml`, `openapi.yaml`, and `openapi.json` in the workspace root, followed by `api/` and `docs/`. An explicit `spec_path` or `--spec` option takes precedence over convention-based discovery.

For monorepos or nested services, read `openapi://specs/catalog` and pass the desired path as `spec_path`.

## Local `$ref` Resolution

Relative `$ref` paths are resolved from the referring file. The loader accepts local regular files inside the workspace and resolves JSON Pointer fragments, including percent-encoding, escaped keys (`~0`, `~1`), and empty keys. Remote references and paths whose canonical `realpath` escapes the workspace boundary are rejected.

- Missing referenced files raise `REF_FILE_NOT_FOUND`, identifying both the referring file and missing target.
- When an entry specification is missing, `openapi://endpoints/*`, `openapi://schemas/*`, and `openapi://spec/diagnostics` resources return `status: "spec_not_found"` with checked candidates, whereas MCP tools (`openapi_query`, `openapi_diagnostics`, `openapi_inspect`) return `isError: true` (`SPEC_NOT_FOUND` / `SPEC_FILE_NOT_FOUND`) and `openapi-mcp check` exits `1`.

Cyclic references are tracked by object identity and replaced with a `[Circular: <ref>]` marker so recursive schemas remain inspectable without infinite expansion.

For OpenAPI 3.1 Schema Objects with sibling keywords alongside `$ref`, the target schema is preserved via `allOf` alongside the local keywords. Schema-resource identifiers (`$id`) and dynamic references (`$dynamicRef`) are outside the supported resolver subset and raise `INVALID_REF`; named `$anchor` definitions are not resolved as fragment anchors.

## Source Mapping & Reverse Schema Usage

`loadOpenApiSpec` parses each YAML/JSON file once using `yaml` v2 `parseDocument` and `LineCounter` ([source-map.ts](../../src/engine/source-map.ts)), producing 1-based `{ file, line, col }` `sourceLocations` for paths, operations, and component schemas without a second parse pass.

During `$ref` expansion, before inlining removes reference boundaries, the loader builds a reverse usage map (`schemaUsages`) linking each local `components.schemas` / `definitions` entry to the operations and sections (`requestBody`, `parameters`, `response:<status>`, or `operation`) that reference it. Both `sourceLocations` and `schemaUsages` are frozen and exposed to indexes and sandbox `helpers`.

## Caching & Resource Limits

The loader caches resolved entry specifications keyed by workspace root and canonical entry path (`${root}\0${entry}`), while `loadRawOpenApiDocument` ([lazy-expander.ts](../../src/engine/lazy-expander.ts)) caches raw parsed documents for $O(\text{endpoints})$ shallow indexing (`buildRawEndpointSummary`) and single-pointer lazy `$ref` expansion (`expandPointerSubtree`, 64-entry subtree cache). On a cache hit, an `O(F)` `statSync` check compares `mtimeMs`, `ctimeMs`, and `size` across all dependencies before falling back to a full read and SHA-256 verification. Deleted `$ref` files and retargeted symlinks invalidate stale cache entries automatically.

Safety limits enforced during loading (default / bounded environment overrides via `resolveSpecLimits`):
- **Source files:** max `128` files (`OPENAPI_MCP_MAX_SPEC_FILES`, `1..1024`), max `8 MiB` cumulative input (`OPENAPI_MCP_MAX_SPEC_BYTES`, `1 KiB..64 MiB`)
- **Expansion & caching:** max `250,000` node visits (`OPENAPI_MCP_MAX_NODE_VISITS`, `1,000..2,000,000`), max depth `128`, max `8 MiB` serialized snapshot, max `8` cached specs (`OPENAPI_MCP_MAX_CACHED_SPECS`, `1..32`)
- **Telemetry override:** `OPENAPI_MCP_LOG_PATH` overrides the default log path (`<workspaceRoot>/.openapi-mcp/openapi.log` when `.openapi-mcp/` exists, otherwise `~/.openapi-mcp/openapi.log`)
- **Error codes:** `WORKSPACE_NOT_FOUND`, `INVALID_SPEC_PATH`, `SPEC_NOT_FOUND`, `SPEC_FILE_NOT_FOUND`, `REF_FILE_NOT_FOUND`, `INVALID_REF`, `REMOTE_REF_DENIED`, `PATH_TRAVERSAL_DENIED`, `SPEC_PARSE_ERROR`, `SPEC_CHANGED`, `SPEC_LIMIT`
