---
title: Spec Loader & $ref Resolution
description: How OpenAPI MCP discovers specs, resolves multi-file local $refs safely, tracks source lines, and caches snapshots.
badge: Engine
---

Every MCP resource, diagnostic check, diff, and sandbox query reads from a frozen, resolved snapshot produced by `loadOpenApiSpec`.

## Automatic Spec Discovery

When `--spec` or `spec_path` is omitted, OpenAPI MCP looks for `openapi.yml`, `openapi.yaml`, or `openapi.json` in this order:

1. Workspace root
2. `api/`
3. `docs/`

### Missing-Spec Behavior by Surface

| Surface | Behavior when entry spec is missing |
| :--- | :--- |
| **MCP Resources** (`openapi://endpoints/*`, `openapi://schemas/*`, `openapi://spec/diagnostics`) | Returns JSON `{ status: "spec_not_found", workspaceRoot, checkedCandidates, hint }`. |
| **MCP Tools** (`openapi_query`, `openapi_diagnostics`, `openapi_inspect`, `openapi_diff`) | Returns `isError: true` with `SPEC_NOT_FOUND` or `SPEC_FILE_NOT_FOUND` and a recovery hint. |
| **CLI** (`openapi-mcp check`, `openapi-mcp diff`) | Prints the error to `stderr` and exits with code `1`. |

## Local `$ref` Resolution & Workspace Boundaries

OpenAPI MCP resolves multi-file specifications locally while enforcing strict workspace boundaries:

- **Workspace confinement**: Relative `$ref` targets are resolved from the referring file. Remote URLs (`http://`, `https://`, etc.) and paths whose canonical `realpath` escapes the workspace root are rejected (`REMOTE_REF_DENIED`, `PATH_TRAVERSAL_DENIED`).
- **`O_NOFOLLOW` symlink & atomic read protection**: Source files are opened with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` so symlinks are not followed at open time, verified as regular files via `fstatSync`, and checked before/after reading for `mtimeMs`, `ctimeMs`, and byte count consistency (`SPEC_CHANGED` if modified mid-read).
- **Missing referenced files**: Missing local `$ref` files raise `REF_FILE_NOT_FOUND`, identifying both the target and referring file.
- **Circular references**: Cycles are detected by object identity and replaced with `[Circular: <ref>]` so recursive schemas remain inspectable without infinite loops.
- **OpenAPI 3.1 sibling keywords**: When a Schema Object has sibling keywords alongside `$ref`, the target schema is preserved via `allOf` alongside the local keywords. Schema-resource identifiers (`$id`) and dynamic references (`$dynamicRef`) are outside the supported subset and return an explicit `INVALID_REF` error; named `$anchor` definitions are simply not resolved as fragment anchors (fragments must use JSON Pointers starting with `/`).
- **Source line tracking & reverse usages**: YAML and JSON files are parsed in a single pass with `yaml` v2 (`parseDocument` + `LineCounter`) to record 1-based `{ file, line, col }` source locations and pre-expansion `schemaUsages` before `$ref` inlining merges files together.

## Caching & Safety Limits

Up to `8` entry specs are cached in memory (keyed by `${root}\0${entry}`) and automatically invalidated whenever any referenced file's `mtimeMs`, `ctimeMs`, `size`, or SHA-256 hash changes (including deleted `$ref` files or retargeted paths). Lazy subtree expansion (`openapi_inspect({ pointer })`) similarly invalidates cached subtrees on external `$ref` edits and resolves nested relative `$ref`s against their target files.

| Limit | Cap | Env Override |
| :--- | :--- | :--- |
| Referenced source files | Max `128` files | `OPENAPI_MCP_MAX_SPEC_FILES` (`1..1024`) |
| Cumulative input size | Max `8 MiB` | `OPENAPI_MCP_MAX_SPEC_BYTES` (`1 KiB..64 MiB`) |
| Expansion node visits | Max `250,000` nodes | `OPENAPI_MCP_MAX_NODE_VISITS` (`1,000..2,000,000`) |
| Cached entry specs | Max `8` specs | `OPENAPI_MCP_MAX_CACHED_SPECS` (`1..32`) |
| Reference nesting depth | Max `128` levels | — |
| Serialized snapshot size | Max `8 MiB` | — |

### Loader Error Codes

`WORKSPACE_NOT_FOUND`, `INVALID_SPEC_PATH`, `SPEC_NOT_FOUND`, `SPEC_FILE_NOT_FOUND`, `REF_FILE_NOT_FOUND`, `INVALID_REF`, `REMOTE_REF_DENIED`, `PATH_TRAVERSAL_DENIED`, `SPEC_PARSE_ERROR`, `SPEC_CHANGED`, `SPEC_LIMIT`.
