import { statSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import packageInfo from '../../package.json' with { type: 'json' };
const OPENAPI_MCP_VERSION: string = packageInfo.version;
import { MAX_RESULT_BYTES, enforceSerializedByteBudget } from '../engine/budget.js';
import {
  DEFAULT_MAX_BYTES,
  assertWorkspaceRoot,
  buildEndpointIndex,
  buildRawEndpointSummary,
  buildSchemaIndex,
  diagnoseOpenApiSpec,
  diffOpenApiSpecs,
  expandPointerSubtree,
  extractSpecMetadata,
  loadOpenApiSpec,
  loadRawOpenApiDocument,
  scanWorkspaceSpecs,
  searchEndpoints,
  searchSchemas,
  type LoadedOpenApiSpec,
  type RawOpenApiDocument,
  type SandboxMetadata,
  type SpecDiffChange,
  type SpecDiffReport,
} from '../engine/index.js';
import { isRecord } from '../engine/json.js';
import { MAX_QUERY_CODE_LENGTH, evaluateSandboxQuery } from '../engine/query-sandbox.js';
import { MissingReferenceError } from '../engine/spec-loader.js';
import { OPENAPI_PROMPTS, getOpenApiPrompt } from './prompts.js';
import { OPENAPI_RESOURCES, registerResourceHandlers } from './resources.js';
import { resolveEffectiveDefaultSpec } from './spec-selection.js';
import { OpenApiTelemetry } from '../telemetry/telemetry.js';

export { OPENAPI_MCP_VERSION, OPENAPI_PROMPTS, OPENAPI_RESOURCES, getOpenApiPrompt };

const QUERY_NAME = 'openapi_query';
const DIFF_NAME = 'openapi_diff';
const DIAGNOSTICS_NAME = 'openapi_diagnostics';
const INSPECT_NAME = 'openapi_inspect';

export const OPENAPI_MCP_INSTRUCTIONS = [
  'Use openapi-mcp in local Code Mode (index-first, lazy-expand on demand):',
  '1. Monorepos: list specs via `openapi://specs/catalog` or `openapi_inspect({ target: "catalog" })`, then pass `workspace_path`/`spec_path` consistently.',
  '2. Index first: browse endpoints (`openapi://endpoints/index`, `openapi://endpoints/search`, or `openapi_inspect({ target: "endpoints" })` with O(endpoints) lazy load and filters) for 2xx/4xx/5xx status codes, auth schemes, and `sourceLocation`; browse schemas and reverse usage via `openapi://schemas/index`, `openapi://schemas/search`, or `openapi_inspect({ target: "schemas" })`.',
  '3. Expand or query: lazily expand one operation/schema via `openapi_inspect({ pointer: "/paths/~1users/get" })` before full-spec queries, or run `openapi_query` with targeted JS against resolved `spec` and `helpers` (`helpers.op`, `helpers.example`, `helpers.schemaRefs`, `helpers.meta`).',
  '4. Validate & diff: run contract health checks via `openapi_diagnostics` / `openapi://spec/diagnostics`, and compare two local specs (`base_spec_path` vs `target_spec_path`) via `openapi_diff` for breaking vs non-breaking changes.',
  `5. Keep queries scoped to specific paths or schemas; default \`max_bytes\` is ${DEFAULT_MAX_BYTES} UTF-8 bytes of result text.`,
].join('\n');

const QueryArgsSchema = z.strictObject({
  code: z.string().regex(/\S/).max(MAX_QUERY_CODE_LENGTH).describe(
    "JavaScript expression or function body evaluated against `spec` and read-only `helpers` (op, example, schemaRefs, meta), e.g. helpers.op('POST', '/orders') or spec.paths['/users']?.get?.responses."
  ),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace.'),
  workspace_path: z.string().regex(/\S/).optional().describe('Workspace for this query. When a server root is configured, this path must remain within it.'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for successful query JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const DiffArgsSchema = z.strictObject({
  base_spec_path: z.string().regex(/\S/).describe('Path to the baseline OpenAPI spec inside the workspace.'),
  target_spec_path: z.string().regex(/\S/).describe('Path to the target/updated OpenAPI spec inside the workspace.'),
  workspace_path: z.string().regex(/\S/).optional().describe('Workspace for both specs. When a server root is configured, this path must remain within it.'),
  include_non_breaking: z.boolean().optional().describe('Set false to return breaking items and aggregate non-breaking counts only (default: true).'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for diff JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const DiagnosticsArgsSchema = z.strictObject({
  workspace_path: z.string().regex(/\S/).optional().describe('Workspace root directory. When a server root is configured, this path must remain within it.'),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace.'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for diagnostics JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const InspectArgsSchema = z.strictObject({
  target: z.enum(['catalog', 'endpoints', 'schemas']).default('endpoints').describe(
    "Inspection target: 'catalog' (workspace OpenAPI files), 'endpoints' (index/search), or 'schemas' (components/definitions index/search)."
  ),
  workspace_path: z.string().regex(/\S/).optional().describe('Workspace root directory. When a server root is configured, this path must remain within it.'),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace (used for endpoints/schemas).'),
  query: z.string().trim().optional().describe('Case-insensitive substring search filter.'),
  tag: z.string().trim().optional().describe('Exact tag filter (endpoints target).'),
  method: z.string().trim().min(1).optional().describe('HTTP method filter (endpoints target).'),
  path_prefix: z.string().trim().min(1).optional().describe('Path prefix filter (endpoints target).'),
  operation_id: z.string().trim().optional().describe('Exact operationId filter (endpoints target).'),
  missing_error_contracts: z.boolean().optional().describe('Filter endpoints missing (true) or having (false) 4xx/5xx error responses.'),
  used_by_path: z.string().trim().optional().describe('Filter schemas used by endpoints matching this path substring (schemas target).'),
  unused_only: z.boolean().optional().describe('Filter schemas with zero (true) or >=1 (false) endpoint usages (schemas target).'),
  pointer: z.string().trim().min(1).optional().describe('Optional JSON Pointer (e.g. "/paths/~1users/get" or "/components/schemas/Order") for lazy single-subtree expansion.'),
  offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0).'),
  limit: z.number().int().min(1).max(100).optional().describe('Maximum items per page when filtering or paginating (default: 20 when paginated).'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for inspect JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const OPENAPI_TOOLS = [
  {
    name: QUERY_NAME,
    description:
      'Query the resolved, read-only OpenAPI spec using synchronous JavaScript against `spec` and built-in `helpers` (`helpers.op`, `helpers.example`, `helpers.schemaRefs`, `helpers.meta`).',
    inputSchema: z.toJSONSchema(QueryArgsSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: DIFF_NAME,
    description:
      'Compare two local OpenAPI specs (`base_spec_path` vs `target_spec_path`) and classify semantic contract changes into breaking vs non-breaking.',
    inputSchema: z.toJSONSchema(DiffArgsSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: DIAGNOSTICS_NAME,
    description:
      'Run multi-issue contract diagnostics on a local OpenAPI spec (broken $refs, duplicate operationIds, undeclared path params, unknown security schemes, missing error/auth contracts) with explicit `workspace_path` and `spec_path` support.',
    inputSchema: z.toJSONSchema(DiagnosticsArgsSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: INSPECT_NAME,
    description:
      'Discover workspace OpenAPI files (`catalog`), inspect/search compact endpoint (`O(endpoints)` lazy load) and schema indexes, or lazily expand a single JSON Pointer subtree (`pointer`, e.g. "/paths/~1users/get") without resolving the entire spec.',
    inputSchema: z.toJSONSchema(InspectArgsSchema, { io: 'input' }),
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

export interface OpenApiMcpServerOptions {
  defaultRootDir?: string;
  defaultSpecPath?: string;
}

function formatInvalidArgsError(error: z.ZodError, example: string) {
  const issues = error.issues
    .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
    .join('; ');
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: `INVALID_ARGUMENTS: ${issues}.\n\nExample: ${example}` }],
  };
}

function resolveEffectiveMaxBytes(maxBytes?: number): number {
  return typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.min(MAX_RESULT_BYTES, Math.max(1, Math.floor(maxBytes)))
    : DEFAULT_MAX_BYTES;
}

function summarizeDiffChangesByCode(changes: readonly SpecDiffChange[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const change of changes) {
    counts[change.code] = (counts[change.code] ?? 0) + 1;
  }
  return counts;
}

function formatBudgetedDiffResult(
  report: SpecDiffReport,
  includeNonBreaking: boolean,
  maxBytes?: number
) {
  const effectiveMaxBytes = resolveEffectiveMaxBytes(maxBytes);
  if (!includeNonBreaking) {
    const omittedPayload = {
      ...report,
      nonBreaking: [],
      nonBreakingOmitted: true,
      nonBreakingSummary: summarizeDiffChangesByCode(report.nonBreaking),
    };
    return formatBudgetedToolResult(omittedPayload, JSON.stringify(omittedPayload, null, 2), maxBytes);
  }

  const fullText = JSON.stringify(report, null, 2);
  if (Buffer.byteLength(fullText, 'utf8') <= effectiveMaxBytes) {
    return formatBudgetedToolResult(report, fullText, maxBytes);
  }

  const compacted = {
    ...report,
    nonBreaking: [],
    nonBreakingTruncatedByBudget: true,
    nonBreakingSummary: summarizeDiffChangesByCode(report.nonBreaking),
    hint: `Non-breaking details (${report.summary.nonBreakingCount} changes) were summarized to fit the ${effectiveMaxBytes}-byte budget while preserving all breaking changes. Pass a larger max_bytes to inspect individual non-breaking items.`,
  };
  return formatBudgetedToolResult(compacted, JSON.stringify(compacted, null, 2), maxBytes);
}

function formatBudgetedToolResult(value: unknown, text: string, maxBytes?: number, toolName?: string) {
  const result = enforceSerializedByteBudget(value, text, maxBytes, toolName);
  if (!result.ok) {
    return {
      isError: true as const,
      content: [{ type: 'text' as const, text: result.text }],
      structuredContent: { ...result.errorPayload },
    };
  }
  return {
    content: [{ type: 'text' as const, text: result.text }],
    ...(isRecord(result.data) ? { structuredContent: result.data } : {}),
  };
}

function buildActionableToolError(err: unknown, toolName: string = QUERY_NAME): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (err instanceof MissingReferenceError) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
  let recoveryHint: string;
  if (rawMessage.startsWith('SPEC_NOT_FOUND:') || rawMessage.startsWith('SPEC_FILE_NOT_FOUND:')) {
    recoveryHint =
      'Pass `workspace_path` pointing to the repository root and/or `spec_path` (e.g. `spec_path: "api/openapi.yml"`).';
  } else if (rawMessage.startsWith('PATH_TRAVERSAL_DENIED:') || rawMessage.startsWith('REMOTE_REF_DENIED:')) {
    recoveryHint =
      'Ensure `spec_path` and all `$ref` targets remain local files inside the configured `workspace_path`.';
  } else if (rawMessage.startsWith('SANDBOX_FORBIDDEN_API:')) {
    recoveryHint =
      'Use pure synchronous JS reads on `spec` without Node/Bun/network globals, e.g. `{ code: "spec.paths[\'/users\']?.get?.responses" }`.';
  } else if (rawMessage.startsWith('SANDBOX_TIMEOUT:')) {
    recoveryHint =
      'Avoid unbounded loops or scanning huge trees; target a single endpoint or schema key, e.g. `{ code: "Object.keys(spec.paths ?? {})" }`.';
  } else if (rawMessage.startsWith('SANDBOX_SYNTAX_ERROR:') || rawMessage.startsWith('SANDBOX_RUNTIME_ERROR:')) {
    recoveryHint =
      'Check endpoint/schema keys via `openapi://endpoints/index` or `{ code: "Object.keys(spec.paths ?? {})" }`, then retry with valid JS such as `{ code: "spec.paths[\'/users\']?.post" }`.';
  } else if (toolName === INSPECT_NAME) {
    recoveryHint =
      'Verify `openapi_inspect` arguments (`target`, optional `pointer`, `spec_path`, `workspace_path`, `offset`, `limit`, `max_bytes`). Example: `openapi_inspect({ target: "endpoints", query: "users" })` or `openapi_inspect({ pointer: "/paths/~1users/get" })`.';
  } else if (toolName === DIFF_NAME) {
    recoveryHint =
      'Verify `base_spec_path` and `target_spec_path` inside the workspace. Example: `openapi_diff({ base_spec_path: "openapi.yml", target_spec_path: "docs/openapi.yml" })`.';
  } else if (toolName === DIAGNOSTICS_NAME) {
    recoveryHint =
      'Verify `workspace_path` and optional `spec_path`. Example: `openapi_diagnostics({ spec_path: "openapi.yml" })`.';
  } else {
    recoveryHint =
      'Verify arguments (`code`, optional `spec_path`, `workspace_path`, `max_bytes`). Example: `openapi_query({ code: "spec.paths[\'/users\']?.get?.responses" })`.';
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `${rawMessage}\n\nNext step: ${recoveryHint}` }],
  };
}

export function createOpenApiMcpServer(options: OpenApiMcpServerOptions = {}): Server {
  const configuredRoot = options.defaultRootDir?.trim() || undefined;
  let dynamicDefaultRoot: string | undefined;
  const getDefaultRoot = () => configuredRoot ?? dynamicDefaultRoot ?? process.cwd();
  const defaultSpec = options.defaultSpecPath?.trim() || undefined;
  const sandboxMetaCache = new WeakMap<object, SandboxMetadata>();
  const endpointIndexCache = new WeakMap<object, ReturnType<typeof buildEndpointIndex>>();
  const schemaIndexCache = new WeakMap<object, ReturnType<typeof buildSchemaIndex>>();

  function getRelativeSpecPath(loaded: LoadedOpenApiSpec): string {
    return relative(loaded.rootDir, loaded.specPath).replace(/\\/g, '/') || loaded.specPath;
  }

  function readSpec(root?: string, specPath?: string) {
    const baseRoot = getDefaultRoot();
    const targetRoot = root ?? baseRoot;
    const effectiveDefaultSpec = resolveEffectiveDefaultSpec(root, baseRoot, defaultSpec, configuredRoot);
    return loadOpenApiSpec({
      rootDir: targetRoot,
      specPath: specPath ?? effectiveDefaultSpec,
      allowedRootDir: configuredRoot,
    });
  }

  function readRawSpec(root?: string, specPath?: string): RawOpenApiDocument {
    const baseRoot = getDefaultRoot();
    const targetRoot = root ?? baseRoot;
    const effectiveDefaultSpec = resolveEffectiveDefaultSpec(root, baseRoot, defaultSpec, configuredRoot);
    return loadRawOpenApiDocument({
      rootDir: targetRoot,
      specPath: specPath ?? effectiveDefaultSpec,
      allowedRootDir: configuredRoot,
    });
  }

  function getEndpointIndex(loaded: LoadedOpenApiSpec) {
    let index = endpointIndexCache.get(loaded.spec);
    if (!index) {
      index = buildEndpointIndex(loaded.spec, loaded.specPath, loaded.sourceLocations);
      endpointIndexCache.set(loaded.spec, index);
    }
    return index;
  }

  function getSchemaIndex(loaded: LoadedOpenApiSpec) {
    let schemaIndex = schemaIndexCache.get(loaded.spec);
    if (!schemaIndex) {
      schemaIndex = buildSchemaIndex(loaded.spec, loaded.specPath, loaded.sourceLocations, loaded.schemaUsages);
      schemaIndexCache.set(loaded.spec, schemaIndex);
    }
    return schemaIndex;
  }

  const server = new Server(
    { name: 'openapi-mcp', version: OPENAPI_MCP_VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: OPENAPI_MCP_INSTRUCTIONS,
    }
  );

  let pendingRootsRefresh: Promise<void> | undefined;
  const refreshClientRoots = async (): Promise<void> => {
    if (configuredRoot) return;
    try {
      if (!server.getClientCapabilities()?.roots) return;
      const { roots } = await server.listRoots(undefined, { timeout: 2000 });
      for (const entry of roots) {
        if (typeof entry.uri === 'string' && entry.uri.startsWith('file://')) {
          try {
            dynamicDefaultRoot = assertWorkspaceRoot(fileURLToPath(entry.uri));
            return;
          } catch {
            // Try next root if entry does not exist locally.
          }
        }
      }
    } catch {
      // Ignore clients that advertise roots capability without answering roots/list.
    }
  };

  const ensureRootsReady = async (): Promise<void> => {
    if (pendingRootsRefresh) {
      await pendingRootsRefresh;
    }
  };

  server.oninitialized = () => {
    pendingRootsRefresh = refreshClientRoots();
  };
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    pendingRootsRefresh = refreshClientRoots();
    await pendingRootsRefresh;
  });

  registerResourceHandlers(server, {
    getDefaultRoot,
    configuredRoot,
    defaultSpec,
    ensureRootsReady,
    readSpec,
    getEndpointIndex,
    getSchemaIndex,
  });

  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: OPENAPI_PROMPTS.map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      arguments: p.arguments.map((a) => ({ ...a })),
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, (request) =>
    getOpenApiPrompt(request.params.name, request.params.arguments)
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: OPENAPI_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: { ...t.annotations },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    await ensureRootsReady();
    const startedMs = performance.now();
    const { name, arguments: rawArgs } = request.params;
    const argsObj = isRecord(rawArgs) ? rawArgs : {};
    const telemetryCtx: {
      workspaceRoot: string;
      specPath?: string;
      sourceBytes?: number;
      action?: string;
    } = {
      workspaceRoot: getDefaultRoot(),
      action: typeof argsObj.target === 'string' ? argsObj.target : undefined,
    };

    const readSpecWithTelemetry = (root?: string, specPath?: string) => {
      const loaded = readSpec(root, specPath);
      telemetryCtx.workspaceRoot = loaded.rootDir;
      telemetryCtx.specPath = getRelativeSpecPath(loaded);
      try {
        const st = statSync(loaded.specPath);
        if (st.isFile() && st.size > 0) {
          telemetryCtx.sourceBytes = (telemetryCtx.sourceBytes ?? 0) + st.size;
        }
      } catch {
        // Ignore stat failures for telemetry.
      }
      return loaded;
    };

    const readRawSpecWithTelemetry = (root?: string, specPath?: string): RawOpenApiDocument => {
      const rawDoc = readRawSpec(root, specPath);
      telemetryCtx.workspaceRoot = rawDoc.rootDir;
      telemetryCtx.specPath = relative(rawDoc.rootDir, rawDoc.entryPath).replace(/\\/g, '/') || rawDoc.entryPath;
      if (rawDoc.entryFingerprint.size > 0) {
        telemetryCtx.sourceBytes = (telemetryCtx.sourceBytes ?? 0) + rawDoc.entryFingerprint.size;
      }
      return rawDoc;
    };

    const executeToolCall = async () => {
      if (name === DIFF_NAME) {
        const parsed = DiffArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return formatInvalidArgsError(
            parsed.error,
            'openapi_diff({ base_spec_path: "openapi.yml", target_spec_path: "docs/openapi.yml" })'
          );
        }
        const { base_spec_path, target_spec_path, workspace_path: root, include_non_breaking, max_bytes } = parsed.data;
        try {
          const baseLoaded = readSpecWithTelemetry(root, base_spec_path);
          const targetLoaded = readSpecWithTelemetry(root, target_spec_path);
          const report = diffOpenApiSpecs(baseLoaded.spec, targetLoaded.spec, {
            base: base_spec_path,
            target: target_spec_path,
          });
          return formatBudgetedDiffResult(report, include_non_breaking !== false, max_bytes);
        } catch (err) {
          return buildActionableToolError(err, DIFF_NAME);
        }
      }

      if (name === DIAGNOSTICS_NAME) {
        const parsed = DiagnosticsArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return formatInvalidArgsError(
            parsed.error,
            'openapi_diagnostics({ workspace_path: "/path/to/repo", spec_path: "openapi.yml" })'
          );
        }
        const { workspace_path: root, spec_path, max_bytes } = parsed.data;
        try {
          const baseRoot = getDefaultRoot();
          const targetRoot = root ?? baseRoot;
          const effectiveSpec = spec_path ?? resolveEffectiveDefaultSpec(root, baseRoot, defaultSpec, configuredRoot);
          const report = diagnoseOpenApiSpec({
            rootDir: targetRoot,
            specPath: effectiveSpec,
            allowedRootDir: configuredRoot,
          });
          telemetryCtx.workspaceRoot = assertWorkspaceRoot(targetRoot, configuredRoot);
          telemetryCtx.specPath = relative(telemetryCtx.workspaceRoot, report.specPath).replace(/\\/g, '/') || report.specPath;
          const reportText = JSON.stringify(report, null, 2);
          const effectiveMaxBytes = resolveEffectiveMaxBytes(max_bytes);
          if (Buffer.byteLength(reportText, 'utf8') <= effectiveMaxBytes) {
            return formatBudgetedToolResult(report, reportText, max_bytes, DIAGNOSTICS_NAME);
          }
          // Group repetitive diagnostics by code so large specs fit within the default response budget.
          const grouped = new Map<string, { code: string; severity: string; count: number; samples: typeof report.issues }>();
          for (const issue of report.issues) {
            const key = `${issue.severity}:${issue.code}`;
            let entry = grouped.get(key);
            if (!entry) {
              entry = { code: issue.code, severity: issue.severity, count: 0, samples: [] };
              grouped.set(key, entry);
            }
            entry.count++;
            if (entry.samples.length < 5) entry.samples.push(issue);
          }
          const compactedReport = {
            ...report,
            truncatedByBudget: true,
            totalIssues: report.issues.length,
            groupedIssues: [...grouped.values()],
            issues: report.issues.slice(0, 15),
            hint: 'Diagnostics exceeded max_bytes; returning grouped summary + first 15 issues. Pass a larger max_bytes for full issue list.',
          };
          return formatBudgetedToolResult(compactedReport, JSON.stringify(compactedReport, null, 2), max_bytes, DIAGNOSTICS_NAME);
        } catch (err) {
          return buildActionableToolError(err, DIAGNOSTICS_NAME);
        }
      }

      if (name === INSPECT_NAME) {
        const parsed = InspectArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return formatInvalidArgsError(
            parsed.error,
            'openapi_inspect({ target: "endpoints", workspace_path: "/path/to/repo", query: "orders", limit: 20 })'
          );
        }
        const {
          target,
          workspace_path: root,
          spec_path,
          query: q,
          tag,
          method,
          path_prefix: pathPrefix,
          operation_id: operationId,
          missing_error_contracts: missingErrorContracts,
          used_by_path: usedByPath,
          unused_only: unusedOnly,
          pointer,
          offset,
          limit,
          max_bytes,
        } = parsed.data;
        telemetryCtx.action = target;
        try {
          if (target === 'catalog') {
            if (pointer) {
              throw new Error(
                'INVALID_ARGUMENT: `pointer` cannot be combined with `target: "catalog"`. Omit `pointer` for workspace discovery or use `target: "endpoints"` / `"schemas"` with `pointer`.'
              );
            }
            const targetRoot = assertWorkspaceRoot(root ?? getDefaultRoot(), configuredRoot);
            telemetryCtx.workspaceRoot = targetRoot;
            const catalog = scanWorkspaceSpecs(targetRoot);
            const payload = catalog.skippedDirCount > 0
              ? {
                  rootDir: targetRoot,
                  specPaths: catalog.specPaths,
                  skippedDirCount: catalog.skippedDirCount,
                  skippedDirs: catalog.skippedDirs,
                }
              : { rootDir: targetRoot, specPaths: catalog.specPaths };
            return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes, INSPECT_NAME);
          }

          if (pointer) {
            const rawDoc = readRawSpecWithTelemetry(root, spec_path);
            const relSpecPath = relative(rawDoc.rootDir, rawDoc.entryPath).replace(/\\/g, '/') || rawDoc.entryPath;
            const expanded = expandPointerSubtree(rawDoc, pointer);
            const payload = {
              specPath: relSpecPath,
              pointer: expanded.pointer,
              nodeVisits: expanded.nodeVisits,
              fromCache: expanded.fromCache,
              value: expanded.value,
            };
            return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes, INSPECT_NAME);
          }

          if (target !== 'schemas') {
            const rawDoc = readRawSpecWithTelemetry(root, spec_path);
            const relSpecPath = relative(rawDoc.rootDir, rawDoc.entryPath).replace(/\\/g, '/') || rawDoc.entryPath;
            const effectiveMaxBytes = resolveEffectiveMaxBytes(max_bytes);
            const hasEndpointFilters =
              q !== undefined || tag !== undefined || method !== undefined || pathPrefix !== undefined ||
              operationId !== undefined || missingErrorContracts !== undefined;
            const isPaginatedRequest = offset > 0 || limit !== undefined;
            const endpointIndex = buildRawEndpointSummary(rawDoc);
            const makePaged = (pageLimit: number, truncatedByBudget = false) => {
              const page = searchEndpoints(endpointIndex.endpoints, {
                q,
                tag,
                method,
                pathPrefix,
                operationId,
                missingErrorContracts,
                offset,
                limit: pageLimit,
              });
              return {
                specPath: relSpecPath,
                title: endpointIndex.title,
                version: endpointIndex.version,
                openapiVersion: endpointIndex.openapiVersion,
                totalEndpoints: endpointIndex.totalEndpoints,
                tags: endpointIndex.tags,
                endpointsWithErrorContracts: endpointIndex.endpointsWithErrorContracts,
                endpointsMissingErrorContractsCount: endpointIndex.endpointsMissingErrorContracts.length,
                ...(missingErrorContracts ? { endpointsMissingErrorContracts: endpointIndex.endpointsMissingErrorContracts } : {}),
                offset,
                limit: pageLimit,
                totalMatches: page.totalMatches,
                hasMore: offset + page.endpoints.length < page.totalMatches,
                ...(truncatedByBudget
                  ? { truncatedByBudget: true, hint: 'Full endpoint index exceeded max_bytes; returning paginated slice. Pass offset/limit or filters (q, tag, method, pathPrefix).' }
                  : {}),
                endpoints: page.endpoints,
              };
            };

            if (hasEndpointFilters || isPaginatedRequest) {
              const payload = makePaged(limit ?? 20);
              return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes, INSPECT_NAME);
            }
            const fullPayload = { ...endpointIndex, specPath: relSpecPath };
            const fullText = JSON.stringify(fullPayload, null, 2);
            if (Buffer.byteLength(fullText, 'utf8') <= effectiveMaxBytes) {
              return formatBudgetedToolResult(fullPayload, fullText, max_bytes, INSPECT_NAME);
            }
            const pagedFallback = makePaged(20, true);
            return formatBudgetedToolResult(pagedFallback, JSON.stringify(pagedFallback, null, 2), max_bytes, INSPECT_NAME);
          }

          const loaded = readSpecWithTelemetry(root, spec_path);
          const relSpecPath = getRelativeSpecPath(loaded);
          const effectiveMaxBytes = resolveEffectiveMaxBytes(max_bytes);
          const hasSchemaFilters =
            q !== undefined || usedByPath !== undefined || unusedOnly !== undefined;
          const isPaginatedRequest = offset > 0 || limit !== undefined;

          const schemaIndex = getSchemaIndex(loaded);
          const makePaged = (pageLimit: number, truncatedByBudget = false) => {
            const page = searchSchemas(schemaIndex.schemas, {
              q,
              usedByPath,
              unusedOnly,
              offset,
              limit: pageLimit,
            });
            return {
              specPath: relSpecPath,
              title: schemaIndex.title,
              version: schemaIndex.version,
              openapiVersion: schemaIndex.openapiVersion,
              totalSchemas: schemaIndex.totalSchemas,
              unusedSchemas: schemaIndex.unusedSchemas,
              offset,
              limit: pageLimit,
              totalMatches: page.totalMatches,
              hasMore: offset + page.schemas.length < page.totalMatches,
              ...(truncatedByBudget
                ? { truncatedByBudget: true, hint: 'Full schema index exceeded max_bytes; returning paginated slice. Pass offset/limit or filters (q, usedByPath, unusedOnly).' }
                : {}),
              schemas: page.schemas,
            };
          };

          if (hasSchemaFilters || isPaginatedRequest) {
            const payload = makePaged(limit ?? 20);
            return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes, INSPECT_NAME);
          }
          const fullPayload = { ...schemaIndex, specPath: relSpecPath };
          const fullText = JSON.stringify(fullPayload, null, 2);
          if (Buffer.byteLength(fullText, 'utf8') <= effectiveMaxBytes) {
            return formatBudgetedToolResult(fullPayload, fullText, max_bytes, INSPECT_NAME);
          }
          const pagedFallback = makePaged(20, true);
          return formatBudgetedToolResult(pagedFallback, JSON.stringify(pagedFallback, null, 2), max_bytes, INSPECT_NAME);
        } catch (err) {
          return buildActionableToolError(err, INSPECT_NAME);
        }
      }

      if (name !== QUERY_NAME) {
        return {
          isError: true as const,
          content: [
            {
              type: 'text' as const,
              text: `Unknown tool '${name}'. Available tools: ${OPENAPI_TOOLS.map((t) => t.name).join(', ')}.`,
            },
          ],
        };
      }

      const parsed = QueryArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return formatInvalidArgsError(parsed.error, `openapi_query({ code: "spec.paths['/users']?.get?.responses" })`);
      }

      const { code, spec_path, workspace_path: root, max_bytes } = parsed.data;
      try {
        const loaded = readSpecWithTelemetry(root, spec_path);
        const relSpecPath = getRelativeSpecPath(loaded);
        let metadata = sandboxMetaCache.get(loaded.spec);
        if (!metadata) {
          metadata = {
            sourceLocations: loaded.sourceLocations,
            schemaUsages: loaded.schemaUsages,
            specMeta: {
              specPath: relSpecPath,
              rootDir: loaded.rootDir,
              ...extractSpecMetadata(loaded.spec),
            },
          };
          sandboxMetaCache.set(loaded.spec, metadata);
        }
        const queryResult = await evaluateSandboxQuery(loaded.spec, code, { metadata });
        const value: unknown = queryResult.text === undefined
          ? { result: null, note: 'Query evaluated to undefined. Use an expression or add a return statement.' }
          : JSON.parse(queryResult.text);
        const text = queryResult.text ?? JSON.stringify(value, null, 2);
        const result = formatBudgetedToolResult(value, text, max_bytes);
        if (!result.isError && !spec_path) {
          result.content.push({ type: 'text' as const, text: `Resolved spec: ${relSpecPath}` });
        }
        return result;
      } catch (err) {
        return buildActionableToolError(err, QUERY_NAME);
      }
    };

    const finalResult = await executeToolCall();
    OpenApiTelemetry.recordToolResponse(
      {
        tool: name,
        action: telemetryCtx.action,
        traceId: typeof argsObj.trace_id === 'string' ? argsObj.trace_id : undefined,
        durationMs: Math.round(performance.now() - startedMs),
        workspaceRoot: telemetryCtx.workspaceRoot,
        specPath: telemetryCtx.specPath,
        sourceBytes: telemetryCtx.sourceBytes,
        errorCode: name !== DIFF_NAME && name !== DIAGNOSTICS_NAME && name !== INSPECT_NAME && name !== QUERY_NAME ? 'UNKNOWN_TOOL' : undefined,
      },
      finalResult
    );
    return finalResult;
  });

  return server;
}
