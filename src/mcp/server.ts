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
import { MAX_RESULT_BYTES, enforceSerializedByteBudget } from '../engine/budget.js';
import {
  DEFAULT_MAX_BYTES,
  assertWorkspaceRoot,
  buildEndpointIndex,
  buildSchemaIndex,
  diagnoseOpenApiSpec,
  diffOpenApiSpecs,
  extractSpecMetadata,
  loadOpenApiSpec,
  scanWorkspaceSpecs,
  searchEndpoints,
  searchSchemas,
  type LoadedOpenApiSpec,
  type SandboxMetadata,
  type SpecDiffChange,
  type SpecDiffReport,
} from '../engine/index.js';
import { isRecord } from '../engine/json.js';
import { MAX_QUERY_CODE_LENGTH, evaluateSandboxQuery } from '../engine/query-sandbox.js';
import { MissingReferenceError } from '../engine/spec-loader.js';
import { OPENAPI_PROMPTS, getOpenApiPrompt } from './prompts.js';
import { OPENAPI_RESOURCES, registerResourceHandlers } from './resources.js';

export { OPENAPI_PROMPTS, OPENAPI_RESOURCES, getOpenApiPrompt };
export const OPENAPI_MCP_VERSION: string = packageInfo.version;

const QUERY_NAME = 'openapi_query';
const DIFF_NAME = 'openapi_diff';
const DIAGNOSTICS_NAME = 'openapi_diagnostics';
const INSPECT_NAME = 'openapi_inspect';

export const OPENAPI_MCP_INSTRUCTIONS = [
  'Use openapi-mcp in local Code Mode (index-first, query-on-demand):',
  'For monorepos read openapi://specs/catalog (or call openapi_inspect with target="catalog"), then pass root/spec_path consistently.',
  'Discover endpoints with openapi://endpoints/index, openapi://endpoints/search?q=orders&limit=20, or openapi_inspect (supports tag, method, pathPrefix, operationId, missingErrorContracts, root, spec_path). Error status counts indicate declarations only; check errorBodies and query the response for field details.',
  'Inspect reusable models and reverse endpoint usage with openapi://schemas/index, openapi://schemas/search?q=Order, or openapi_inspect(target="schemas"). Run multi-issue contract health checks with openapi://spec/diagnostics or openapi_diagnostics.',
  '1. Read `openapi://endpoints/index` (or call `openapi_inspect`) for endpoints, 2xx/4xx/5xx status codes, auth schemes, and YAML/JSON `sourceLocation`.',
  '2. Use `openapi_query` with targeted JavaScript against `spec` and read-only `helpers` (`helpers.op(method, path)`, `helpers.example(method, path, status?)`, `helpers.schemaRefs(name)`, `helpers.meta()`).',
  '3. Use `openapi_diff` to compare two local specs (`base_spec_path` vs `target_spec_path`) and detect breaking vs non-breaking contract changes.',
  `4. Keep queries scoped to specific paths or schemas. The default \`max_bytes\` is ${DEFAULT_MAX_BYTES} UTF-8 bytes of result text.`,
].join('\n');

const QueryArgsSchema = z.strictObject({
  code: z.string().regex(/\S/).max(MAX_QUERY_CODE_LENGTH).describe(
    "JavaScript expression or function body evaluated against `spec` and read-only `helpers` (op, example, schemaRefs, meta), e.g. helpers.op('POST', '/orders') or spec.paths['/users']?.get?.responses."
  ),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace.'),
  root: z.string().regex(/\S/).optional().describe('Workspace for this query. When a server root is configured, this path must remain within it.'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for successful query JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const DiffArgsSchema = z.strictObject({
  base_spec_path: z.string().regex(/\S/).describe('Path to the baseline OpenAPI spec inside the workspace.'),
  target_spec_path: z.string().regex(/\S/).describe('Path to the target/updated OpenAPI spec inside the workspace.'),
  root: z.string().regex(/\S/).optional().describe('Workspace for both specs. When a server root is configured, this path must remain within it.'),
  include_non_breaking: z.boolean().optional().describe('Set false to return breaking items and aggregate non-breaking counts only (default: true).'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for diff JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const DiagnosticsArgsSchema = z.strictObject({
  root: z.string().regex(/\S/).optional().describe('Workspace root directory. When a server root is configured, this path must remain within it.'),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace.'),
  max_bytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional().describe(
    `UTF-8 budget for diagnostics JSON (default: ${DEFAULT_MAX_BYTES}).`
  ),
});

const InspectArgsSchema = z.strictObject({
  target: z.enum(['catalog', 'endpoints', 'schemas']).default('endpoints').describe(
    "Inspection target: 'catalog' (workspace OpenAPI files), 'endpoints' (index/search), or 'schemas' (components/definitions index/search)."
  ),
  root: z.string().regex(/\S/).optional().describe('Workspace root directory. When a server root is configured, this path must remain within it.'),
  spec_path: z.string().regex(/\S/).optional().describe('Optional path to the OpenAPI spec inside the selected workspace (used for endpoints/schemas).'),
  q: z.string().trim().optional().describe('Case-insensitive substring search filter.'),
  tag: z.string().trim().optional().describe('Exact tag filter (endpoints target).'),
  method: z.string().trim().min(1).optional().describe('HTTP method filter (endpoints target).'),
  pathPrefix: z.string().trim().min(1).optional().describe('Path prefix filter (endpoints target).'),
  operationId: z.string().trim().optional().describe('Exact operationId filter (endpoints target).'),
  missingErrorContracts: z.boolean().optional().describe('Filter endpoints missing (true) or having (false) 4xx/5xx error responses.'),
  usedByPath: z.string().trim().optional().describe('Filter schemas used by endpoints matching this path substring (schemas target).'),
  unusedOnly: z.boolean().optional().describe('Filter schemas with zero (true) or >=1 (false) endpoint usages (schemas target).'),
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
      'Run multi-issue contract diagnostics on a local OpenAPI spec (broken $refs, duplicate operationIds, undeclared path params, unknown security schemes, missing error/auth contracts) with explicit `root` and `spec_path` support.',
    inputSchema: z.toJSONSchema(DiagnosticsArgsSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: INSPECT_NAME,
    description:
      'Discover workspace OpenAPI files (`catalog`) or inspect/search compact endpoint and schema indexes with `root`, `spec_path`, filters, and pagination.',
    inputSchema: z.toJSONSchema(InspectArgsSchema),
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

function formatBudgetedToolResult(value: unknown, text: string, maxBytes?: number) {
  const result = enforceSerializedByteBudget(value, text, maxBytes);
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

function buildActionableToolError(err: unknown): {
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
      'Pass `root` pointing to the repository root and/or `spec_path` (e.g. `spec_path: "api/openapi.yml"`).';
  } else if (rawMessage.startsWith('PATH_TRAVERSAL_DENIED:') || rawMessage.startsWith('REMOTE_REF_DENIED:')) {
    recoveryHint =
      'Ensure `spec_path` and all `$ref` targets remain local files inside the configured workspace `root`.';
  } else if (rawMessage.startsWith('SANDBOX_FORBIDDEN_API:')) {
    recoveryHint =
      'Use pure synchronous JS reads on `spec` without Node/Bun/network globals, e.g. `{ code: "spec.paths[\'/users\']?.get?.responses" }`.';
  } else if (rawMessage.startsWith('SANDBOX_TIMEOUT:')) {
    recoveryHint =
      'Avoid unbounded loops or scanning huge trees; target a single endpoint or schema key, e.g. `{ code: "Object.keys(spec.paths ?? {})" }`.';
  } else if (rawMessage.startsWith('SANDBOX_SYNTAX_ERROR:') || rawMessage.startsWith('SANDBOX_RUNTIME_ERROR:')) {
    recoveryHint =
      'Check endpoint/schema keys via `openapi://endpoints/index` or `{ code: "Object.keys(spec.paths ?? {})" }`, then retry with valid JS such as `{ code: "spec.paths[\'/users\']?.post" }`.';
  } else {
    recoveryHint =
      'Verify arguments (`code`, optional `spec_path`, `root`, `max_bytes`). Example: `openapi_query({ code: "spec.paths[\'/users\']?.get?.responses" })`.';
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
    const effectiveDefaultSpec = root && root !== baseRoot ? undefined : defaultSpec;
    return loadOpenApiSpec({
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
      const { roots } = await server.listRoots();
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

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: OPENAPI_PROMPTS.map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      arguments: p.arguments.map((a) => ({ ...a })),
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) =>
    getOpenApiPrompt(request.params.name, request.params.arguments)
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: OPENAPI_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: { ...t.annotations },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    await ensureRootsReady();
    const { name, arguments: rawArgs } = request.params;

    if (name === DIFF_NAME) {
      const parsed = DiffArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return formatInvalidArgsError(
          parsed.error,
          'openapi_diff({ base_spec_path: "openapi.yml", target_spec_path: "docs/openapi.yml" })'
        );
      }
      const { base_spec_path, target_spec_path, root, include_non_breaking, max_bytes } = parsed.data;
      try {
        const baseLoaded = readSpec(root, base_spec_path);
        const targetLoaded = readSpec(root, target_spec_path);
        const report = diffOpenApiSpecs(baseLoaded.spec, targetLoaded.spec, {
          base: base_spec_path,
          target: target_spec_path,
        });
        return formatBudgetedDiffResult(report, include_non_breaking !== false, max_bytes);
      } catch (err) {
        return buildActionableToolError(err);
      }
    }

    if (name === DIAGNOSTICS_NAME) {
      const parsed = DiagnosticsArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return formatInvalidArgsError(
          parsed.error,
          'openapi_diagnostics({ root: "/path/to/repo", spec_path: "openapi.yml" })'
        );
      }
      const { root, spec_path, max_bytes } = parsed.data;
      try {
        const baseRoot = getDefaultRoot();
        const targetRoot = root ?? baseRoot;
        const effectiveSpec = spec_path ?? (root && root !== baseRoot ? undefined : defaultSpec);
        const report = diagnoseOpenApiSpec({
          rootDir: targetRoot,
          specPath: effectiveSpec,
          allowedRootDir: configuredRoot,
        });
        return formatBudgetedToolResult(report, JSON.stringify(report, null, 2), max_bytes);
      } catch (err) {
        return buildActionableToolError(err);
      }
    }

    if (name === INSPECT_NAME) {
      const parsed = InspectArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return formatInvalidArgsError(
          parsed.error,
          'openapi_inspect({ target: "endpoints", root: "/path/to/repo", q: "orders", limit: 20 })'
        );
      }
      const {
        target,
        root,
        spec_path,
        q,
        tag,
        method,
        pathPrefix,
        operationId,
        missingErrorContracts,
        usedByPath,
        unusedOnly,
        offset,
        limit,
        max_bytes,
      } = parsed.data;
      try {
        if (target === 'catalog') {
          const targetRoot = assertWorkspaceRoot(root ?? getDefaultRoot(), configuredRoot);
          const catalog = scanWorkspaceSpecs(targetRoot);
          const payload = catalog.skippedDirCount > 0
            ? {
                rootDir: targetRoot,
                specPaths: catalog.specPaths,
                skippedDirCount: catalog.skippedDirCount,
                skippedDirs: catalog.skippedDirs,
              }
            : { rootDir: targetRoot, specPaths: catalog.specPaths };
          return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes);
        }

        const loaded = readSpec(root, spec_path);
        const relSpecPath = getRelativeSpecPath(loaded);
        const effectiveMaxBytes = resolveEffectiveMaxBytes(max_bytes);
        const hasEndpointFilters =
          q !== undefined || tag !== undefined || method !== undefined || pathPrefix !== undefined ||
          operationId !== undefined || missingErrorContracts !== undefined;
        const hasSchemaFilters =
          q !== undefined || usedByPath !== undefined || unusedOnly !== undefined;
        const isPaginatedRequest = offset > 0 || limit !== undefined;

        if (target === 'schemas') {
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
            return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes);
          }
          const fullPayload = { ...schemaIndex, specPath: relSpecPath };
          const fullText = JSON.stringify(fullPayload, null, 2);
          if (Buffer.byteLength(fullText, 'utf8') <= effectiveMaxBytes) {
            return formatBudgetedToolResult(fullPayload, fullText, max_bytes);
          }
          const pagedFallback = makePaged(20, true);
          return formatBudgetedToolResult(pagedFallback, JSON.stringify(pagedFallback, null, 2), max_bytes);
        }

        const endpointIndex = getEndpointIndex(loaded);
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
            endpointsMissingErrorContracts: endpointIndex.endpointsMissingErrorContracts,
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
          return formatBudgetedToolResult(payload, JSON.stringify(payload, null, 2), max_bytes);
        }
        const fullPayload = { ...endpointIndex, specPath: relSpecPath };
        const fullText = JSON.stringify(fullPayload, null, 2);
        if (Buffer.byteLength(fullText, 'utf8') <= effectiveMaxBytes) {
          return formatBudgetedToolResult(fullPayload, fullText, max_bytes);
        }
        const pagedFallback = makePaged(20, true);
        return formatBudgetedToolResult(pagedFallback, JSON.stringify(pagedFallback, null, 2), max_bytes);
      } catch (err) {
        return buildActionableToolError(err);
      }
    }

    if (name !== QUERY_NAME) {
      return {
        isError: true,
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

    const { code, spec_path, root, max_bytes } = parsed.data;
    try {
      const loaded = readSpec(root, spec_path);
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
      const queryResult = evaluateSandboxQuery(loaded.spec, code, { metadata });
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
      return buildActionableToolError(err);
    }
  });

  return server;
}
