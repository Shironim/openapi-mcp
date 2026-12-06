# Code Mode Query, Diagnostics, Inspect & Semantic Diff

## `openapi_query`

`openapi_query` evaluates synchronous JavaScript expressions, arrow functions, or statement bodies with `return`. The tool accepts non-empty `code` (required, 1–16,384 characters with at least one non-whitespace character), optional `root` and `spec_path`, and optional integer `max_bytes` (1–1,048,576; default `16384`). When `spec_path` is omitted, a non-breaking `Resolved spec: <path>` text note is appended in a second content block while `content[0].text` and `structuredContent` remain pure query JSON.

```js
helpers.op('POST', '/orders')
helpers.example('POST', '/orders', '422')
helpers.schemaRefs('ProblemDetails')
helpers.meta()
```

### Built-in Read-Only `helpers`

Inside the QuickJS guest runtime, a frozen `helpers` global is exposed alongside `spec` (pure guest JS, zero host callbacks):

- `helpers.op(method, path)`: Returns the merged operation contract with path-level + operation-level `parameters` combined (operation overrides path on matching `in` + `name`), effective `security` (inheriting top-level `spec.security` unless overridden), and `sourceLocation`.
- `helpers.example(method, path, statusCode?)` or `helpers.example(schema)`: Deterministically synthesizes JSON sample payloads (honoring `example`/`examples` → `const` → `default` → `enum` → `format` → `type`, merging `allOf`, respecting `readOnly`/`writeOnly`, and safely terminating `[Circular: ...]` markers).
- `helpers.schemaRefs(schemaName?)`: Returns reverse references (`[{ method, path, section }]`) recorded during `$ref` resolution before inlining.
- `helpers.meta()`: Returns `{ specPath, rootDir, title, version, openapiVersion }` for the active loaded specification.

### Execution & Resource Bounds

- **Isolated timeouts:** Guest spec bootstrap (`JSON.parse` + recursive `Object.freeze`) has a bounded 2,000 ms setup cap, separate from the query execution deadline (default **150 ms**). Large specs do not cause false `SANDBOX_TIMEOUT` failures before the query runs.
- **Memory & stack:** Guest memory is limited to 64 MiB and stack to 512 KiB. Promise/thenable return values are rejected.
- **Byte budget:** Successful result text defaults to 16 KiB UTF-8 (configurable up to 1 MiB). Oversized results return `RESPONSE_BUDGET_EXCEEDED` with available keys and narrowing hints.

---

## `openapi_diagnostics` & `openapi_inspect`

- `openapi_diagnostics({ root?, spec_path?, max_bytes? })`: Runs `diagnoseOpenApiSpec` directly as an MCP tool, supporting explicit `root` overrides (within `--root` when pinned) for clients that do not expose resource templates.
- `openapi_inspect({ target?, root?, spec_path?, q?, tag?, method?, pathPrefix?, operationId?, missingErrorContracts?, usedByPath?, unusedOnly?, pointer?, offset?, limit?, max_bytes? })`: Discovers workspace specs (`target: "catalog"`), queries endpoint (`target: "endpoints"`, $O(\text{endpoints})$ lazy load) or schema (`target: "schemas"`) indexes (`limit` `1–100`, default `20` when paginated), or lazily resolves a single JSON Pointer subtree (`pointer`, e.g. `"/paths/~1users/get"` or `"/components/schemas/Order"`, invalid when combined with `target: "catalog"`). When an unfiltered index exceeds `max_bytes`, it automatically falls back to a paginated slice (`limit: 20`).

---

## `openapi_diff`

`openapi_diff` compares two local OpenAPI specifications inside the configured workspace (`base_spec_path` vs `target_spec_path`, plus optional `root`, `include_non_breaking`, and `max_bytes`).

```json
{
  "base_spec_path": "openapi.yml",
  "target_spec_path": "docs/openapi.yml"
}
```

It returns `hasBreakingChanges`, `summary` (`breakingCount`, `nonBreakingCount`, `addedEndpoints`, `removedEndpoints`, `totalChanges`, `truncated`), `breaking[]`, and `nonBreaking[]`, capping `breaking` and `nonBreaking` at 250 items independently so non-breaking volume never starves breaking detections. If serialized JSON exceeds `max_bytes` (default 16 KiB) or `include_non_breaking: false` is passed, all `breaking` entries are preserved while `nonBreaking` is returned empty with `nonBreakingSummary` (counts by change code) and `nonBreakingTruncatedByBudget: true` or `nonBreakingOmitted: true`.

Classifications:
- **Breaking:** removed endpoints, removed parameters, removed response status codes or media types, new required parameters or request properties, optional-to-required request changes, required-to-optional response changes, schema type changes, removed request enum values, added response enum values.
- **Non-breaking:** added endpoints, newly deprecated endpoints, new optional request parameters/properties, added response statuses or properties, new request media types.
