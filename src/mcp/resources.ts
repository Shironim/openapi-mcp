import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MAX_RESULT_BYTES } from '../engine/budget.js';
import {
  DEFAULT_SPEC_CANDIDATES,
  assertWorkspaceRoot,
  buildEndpointIndex,
  buildSchemaIndex,
  diagnoseOpenApiSpec,
  scanWorkspaceSpecs,
  searchEndpoints,
  searchSchemas,
  type LoadedOpenApiSpec,
} from '../engine/index.js';
import { resolveEffectiveDefaultSpec } from './spec-selection.js';

const INDEX_URI = 'openapi://endpoints/index';
const SEARCH_URI = 'openapi://endpoints/search';
const SCHEMAS_INDEX_URI = 'openapi://schemas/index';
const SCHEMAS_SEARCH_URI = 'openapi://schemas/search';
const DIAGNOSTICS_URI = 'openapi://spec/diagnostics';
const CATALOG_URI = 'openapi://specs/catalog';
const INDEX_SOFT_MAX_BYTES = 64 * 1024;

const RootParams = z.strictObject({ workspace_path: z.string().trim().min(1).optional() });
const SpecParams = RootParams.extend({ spec_path: z.string().trim().min(1).optional() });
const BooleanParam = z.enum(['true', 'false']).transform((v) => v === 'true');
const PaginationParams = {
  offset: z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().nonnegative()).default(0),
  limit: z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().min(1).max(100)).default(20),
};
const SearchParams = SpecParams.extend({
  query: z.string().trim().optional(),
  tag: z.string().trim().optional(),
  method: z.string().trim().min(1).optional(),
  path_prefix: z.string().trim().min(1).optional(),
  operation_id: z.string().trim().optional(),
  missing_error_contracts: BooleanParam.optional(),
  ...PaginationParams,
});
const SchemaSearchParams = SpecParams.extend({
  query: z.string().trim().optional(),
  used_by_path: z.string().trim().optional(),
  unused_only: BooleanParam.optional(),
  ...PaginationParams,
});

export const OPENAPI_RESOURCES = [
  {
    uri: INDEX_URI,
    name: 'OpenAPI Endpoints Index',
    description:
      'Compact index of all OpenAPI endpoints in `METHOD /path — summary — [200, 400, 404, 422, 500]` format, including all 4xx/5xx error status codes, auth schemes, and source locations.',
    mimeType: 'application/json',
  },
  {
    uri: SCHEMAS_INDEX_URI,
    name: 'OpenAPI Component Schemas Index',
    description:
      'Compact index of `components.schemas` (or Swagger `definitions`) with required fields, property keys, source locations, and reverse references (`usedBy`) to endpoints.',
    mimeType: 'application/json',
  },
  {
    uri: DIAGNOSTICS_URI,
    name: 'OpenAPI Spec Diagnostics',
    description:
      'Multi-issue validation & contract quality report: broken $refs, duplicate operationIds, undeclared path params, unknown security schemes, and missing error contracts.',
    mimeType: 'application/json',
  },
  {
    uri: CATALOG_URI,
    name: 'Workspace OpenAPI files',
    description: 'List conventional entry filenames relative to the workspace root.',
    mimeType: 'application/json',
  },
] as const;

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: SEARCH_URI + '{?query,tag,method,path_prefix,operation_id,missing_error_contracts,offset,limit,workspace_path,spec_path}',
    name: 'Search endpoint index',
    description:
      'Search method, path, summary, tags or operation_id by substring. Optional exact tag, method, path_prefix, operation_id, and missing_error_contracts filters. Case-insensitive. Follow nextUri for more.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: INDEX_URI + '{?workspace_path,spec_path}',
    name: 'Selected endpoint index',
    description: 'Read the full soft-capped endpoint index for an explicit workspace_path and spec_path.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: SCHEMAS_SEARCH_URI + '{?query,used_by_path,unused_only,offset,limit,workspace_path,spec_path}',
    name: 'Search component schemas',
    description:
      'Search components.schemas by name, property, or description, filter by endpoint path usage or unused schemas. Follow nextUri for more.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: SCHEMAS_INDEX_URI + '{?workspace_path,spec_path}',
    name: 'Selected component schemas index',
    description: 'Read the full soft-capped components.schemas/definitions index for an explicit workspace_path and spec_path.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: DIAGNOSTICS_URI + '{?workspace_path,spec_path}',
    name: 'Selected spec diagnostics',
    description: 'Run single-pass validation diagnostics on an explicit workspace_path and spec_path.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: CATALOG_URI + '{?workspace_path}',
    name: 'Workspace OpenAPI files for workspace_path',
    description: 'Discover conventional OpenAPI entry filenames inside an explicit workspace_path.',
    mimeType: 'application/json',
  },
] as const;

function jsonResource(uri: string, text: string) {
  return { contents: [{ uri, mimeType: 'application/json', text }] };
}

function buildPaginatedResponse(
  uri: string,
  url: URL,
  page: Record<string, unknown> & { totalMatches: number },
  pageLength: number,
  offset: number,
  limitErrorMessage: string
) {
  const next = offset + pageLength;
  url.searchParams.set('offset', String(next));
  const text = JSON.stringify({ ...page, nextUri: next < page.totalMatches ? url.href : null });
  if (Buffer.byteLength(text) > MAX_RESULT_BYTES) {
    throw new Error(limitErrorMessage);
  }
  return jsonResource(uri, text);
}

function buildSoftCappedIndexResponse(
  uri: string,
  url: URL,
  payload: unknown,
  itemCount: number,
  itemLabel: string,
  filterHint: string
) {
  const text = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(text) > INDEX_SOFT_MAX_BYTES) {
    url.pathname = '/search';
    url.searchParams.set('limit', '20');
    throw new Error(
      `INDEX_LIMIT: Full ${itemLabel} index exceeds ${INDEX_SOFT_MAX_BYTES} bytes (${itemCount} ${itemLabel}s). Read ${url.href} and follow nextUri or add filters (${filterHint}).`
    );
  }
  return jsonResource(uri, text);
}

export interface ResourceHandlerContext {
  getDefaultRoot: () => string;
  configuredRoot?: string;
  defaultSpec?: string;
  ensureRootsReady: () => Promise<void>;
  readSpec: (root?: string, specPath?: string) => LoadedOpenApiSpec;
  getEndpointIndex: (loaded: LoadedOpenApiSpec) => ReturnType<typeof buildEndpointIndex>;
  getSchemaIndex: (loaded: LoadedOpenApiSpec) => ReturnType<typeof buildSchemaIndex>;
}

export function registerResourceHandlers(server: Server, ctx: ResourceHandlerContext): void {
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: OPENAPI_RESOURCES.map((r) => ({ ...r })),
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: RESOURCE_TEMPLATES.map((t) => ({ ...t })),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    await ctx.ensureRootsReady();
    const uri = request.params.uri;
    const isCatalog = uri === CATALOG_URI || uri.startsWith(CATALOG_URI + '?');
    const isSearch = uri === SEARCH_URI || uri.startsWith(SEARCH_URI + '?');
    const isIndex = uri === INDEX_URI || uri.startsWith(INDEX_URI + '?');
    const isSchemaIndex = uri === SCHEMAS_INDEX_URI || uri.startsWith(SCHEMAS_INDEX_URI + '?');
    const isSchemaSearch = uri === SCHEMAS_SEARCH_URI || uri.startsWith(SCHEMAS_SEARCH_URI + '?');
    const isDiagnostics = uri === DIAGNOSTICS_URI || uri.startsWith(DIAGNOSTICS_URI + '?');

    if (isCatalog) {
      const url = new URL(uri);
      const { workspace_path } = RootParams.parse(Object.fromEntries(url.searchParams));
      const targetRoot = assertWorkspaceRoot(workspace_path ?? ctx.getDefaultRoot(), ctx.configuredRoot);
      const catalog = scanWorkspaceSpecs(targetRoot);
      const payload = catalog.skippedDirCount > 0
        ? {
            rootDir: targetRoot,
            specPaths: catalog.specPaths,
            skippedDirCount: catalog.skippedDirCount,
            skippedDirs: catalog.skippedDirs,
          }
        : { rootDir: targetRoot, specPaths: catalog.specPaths };
      const text = JSON.stringify(payload);
      if (Buffer.byteLength(text) > MAX_RESULT_BYTES) throw new Error('CATALOG_LIMIT: Select a narrower workspace root.');
      return jsonResource(uri, text);
    }

    if (!isIndex && !isSearch && !isSchemaIndex && !isSchemaSearch && !isDiagnostics) {
      throw new Error(
        `Unknown resource URI '${uri}'. Available resources: ${OPENAPI_RESOURCES.map((r) => r.uri).join(', ')}, and templates ${RESOURCE_TEMPLATES.map((t) => `'${t.uriTemplate}'`).join(', ')}.`
      );
    }

    const url = new URL(uri);
    const params = Object.fromEntries(url.searchParams);
    const endpointFilters = isSearch ? SearchParams.parse(params) : undefined;
    const schemaFilters = isSchemaSearch ? SchemaSearchParams.parse(params) : undefined;
    const selected = endpointFilters ?? schemaFilters ?? SpecParams.parse(params);
    const defaultRoot = ctx.getDefaultRoot();
    const targetRoot = selected.workspace_path ?? defaultRoot;

    try {
      if (isDiagnostics) {
        const effectiveSpec =
          selected.spec_path ??
          resolveEffectiveDefaultSpec(selected.workspace_path, defaultRoot, ctx.defaultSpec, ctx.configuredRoot);
        const report = diagnoseOpenApiSpec({
          rootDir: targetRoot,
          specPath: effectiveSpec,
          allowedRootDir: ctx.configuredRoot,
        });
        const text = JSON.stringify(report, null, 2);
        if (Buffer.byteLength(text) > MAX_RESULT_BYTES) {
          throw new Error('DIAGNOSTICS_LIMIT: Diagnostics payload exceeds response byte limit.');
        }
        return jsonResource(uri, text);
      }

      const loaded = ctx.readSpec(selected.workspace_path, selected.spec_path);

      if (isSchemaIndex || isSchemaSearch) {
        const schemaIndex = ctx.getSchemaIndex(loaded);
        if (schemaFilters) {
          const page = searchSchemas(schemaIndex.schemas, {
            q: schemaFilters.query,
            usedByPath: schemaFilters.used_by_path,
            unusedOnly: schemaFilters.unused_only,
            offset: schemaFilters.offset,
            limit: schemaFilters.limit,
          });
          return buildPaginatedResponse(
            uri,
            url,
            page,
            page.schemas.length,
            schemaFilters.offset,
            'INDEX_LIMIT: Reduce limit or narrow schema search filters.'
          );
        }
        return buildSoftCappedIndexResponse(
          uri,
          url,
          schemaIndex,
          schemaIndex.totalSchemas,
          'schema',
          'query, used_by_path, unused_only'
        );
      }

      const index = ctx.getEndpointIndex(loaded);
      if (endpointFilters) {
        const page = searchEndpoints(index.endpoints, {
          q: endpointFilters.query,
          tag: endpointFilters.tag,
          method: endpointFilters.method,
          pathPrefix: endpointFilters.path_prefix,
          operationId: endpointFilters.operation_id,
          missingErrorContracts: endpointFilters.missing_error_contracts,
          offset: endpointFilters.offset,
          limit: endpointFilters.limit,
        });
        return buildPaginatedResponse(
          uri,
          url,
          page,
          page.endpoints.length,
          endpointFilters.offset,
          'INDEX_LIMIT: Reduce limit or narrow the filters. For a single oversized operation use openapi_query.'
        );
      }
      return buildSoftCappedIndexResponse(
        uri,
        url,
        index,
        index.totalEndpoints,
        'endpoint',
        'query, tag, method, path_prefix'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('SPEC_NOT_FOUND:') || message.startsWith('SPEC_FILE_NOT_FOUND:')) {
        let canonicalRoot = targetRoot;
        try {
          canonicalRoot = assertWorkspaceRoot(targetRoot, ctx.configuredRoot);
        } catch {
          // Keep raw targetRoot if canonicalization fails
        }
        return jsonResource(
          uri,
          JSON.stringify(
            {
              status: 'spec_not_found',
              workspaceRoot: canonicalRoot,
              checkedCandidates: selected.spec_path || ctx.defaultSpec
                ? [selected.spec_path ?? ctx.defaultSpec]
                : [...DEFAULT_SPEC_CANDIDATES],
              hint: 'Pass ?workspace_path=<repo_dir>&spec_path=<path>, read openapi://specs/catalog?workspace_path=<repo_dir>, or call openapi_inspect / openapi_diagnostics.',
            },
            null,
            2
          )
        );
      }
      throw err;
    }
  });
}
