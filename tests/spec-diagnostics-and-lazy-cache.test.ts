import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildRawEndpointSummary,
  clearLazySpecCache,
  expandPointerSubtree,
  loadRawOpenApiDocument,
} from '../src/engine/lazy-expander.js';
import { diagnoseOpenApiSpec } from '../src/engine/spec-diagnostics.js';
import { clearSpecCache, loadOpenApiSpec } from '../src/engine/spec-loader.js';
import { createOpenApiMcpServer } from '../src/mcp/server.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearLazySpecCache();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OpenAPI Diagnostics & Lazy Cache Invariants', () => {
  it('diagnoseOpenApiSpec never drops fatal errors when 200+ warnings precede them', () => {
    const dir = createTempDir('openapi-diag-trunc-');
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 210; i++) {
      paths[`/items/${i}`] = {
        get: {
          operationId: `getItem${i}`,
          responses: { '200': { description: 'OK' } }, // emits MISSING_ERROR_CONTRACT warning
        },
      };
    }
    paths['/zz-dup'] = {
      get: {
        operationId: 'getItem0', // fatal DUPLICATE_OPERATION_ID error after 210 warnings
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Bad', content: { 'application/json': { schema: { type: 'object' } } } },
        },
      },
    };
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({ openapi: '3.0.3', info: { title: 'Big', version: '1.0.0' }, paths }),
    );

    const report = diagnoseOpenApiSpec({ rootDir: dir });
    expect(report.valid).toBe(false);
    expect(report.summary.errors).toBe(1);
    expect(report.summary.warnings).toBe(210);
    expect(report.summary.truncated).toBe(true);
    expect(report.issues.some((i) => i.code === 'DUPLICATE_OPERATION_ID')).toBe(true);
  });

  it('diagnoseOpenApiSpec scans external $ref files, split pathItems, and schema properties named value', () => {
    const dir = createTempDir('openapi-diag-ext-');
    mkdirSync(join(dir, 'paths'), { recursive: true });
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Split', version: '1.0.0' },
        paths: {
          '/users/{userId}': { $ref: './paths/users.json' },
        },
        components: {
          schemas: {
            Box: {
              type: 'object',
              properties: {
                value: { $ref: '#/components/schemas/MissingTarget' },
              },
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, 'paths/users.json'),
      JSON.stringify({
        get: {
          operationId: 'getUser',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '../schemas/missing.json#/User' },
                },
              },
            },
          },
        },
      }),
    );

    const report = diagnoseOpenApiSpec({ rootDir: dir });
    expect(report.valid).toBe(false);
    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain('UNDECLARED_PATH_PARAMETER');
    expect(codes.filter((c) => c === 'BROKEN_REF').length).toBeGreaterThanOrEqual(2);
  });

  it('loadRawOpenApiDocument invalidates cache on external $ref edits and buildRawEndpointSummary resolves nested refs relative to target file', () => {
    const dir = createTempDir('openapi-lazy-');
    mkdirSync(join(dir, 'paths'), { recursive: true });
    mkdirSync(join(dir, 'schemas'), { recursive: true });
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Lazy', version: '1.0.0' },
        paths: {
          '/orders': { $ref: './paths/orders.json' },
        },
      }),
    );
    writeFileSync(
      join(dir, 'paths/orders.json'),
      JSON.stringify({
        get: {
          summary: 'List orders',
          responses: {
            '200': { $ref: '../schemas/responses.json#/OrderList' },
          },
        },
      }),
    );
    const respPath = join(dir, 'schemas/responses.json');
    writeFileSync(
      respPath,
      JSON.stringify({
        OrderList: {
          description: 'Initial list',
          content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
        },
      }),
    );

    const raw1 = loadRawOpenApiDocument({ rootDir: dir });
    const summary1 = buildRawEndpointSummary(raw1);
    expect(summary1.endpoints[0]?.path).toBe('/orders');

    const sub1 = expandPointerSubtree(raw1, '/paths/~1orders');
    expect(JSON.stringify(sub1.value)).toContain('Initial list');

    // Edit external file only (entry file untouched)
    writeFileSync(
      respPath,
      JSON.stringify({
        OrderList: {
          description: 'Updated list v2',
          content: { 'application/json': { schema: { type: 'object', properties: { total: { type: 'number' } } } } },
        },
      }),
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(respPath, future, future);

    const raw2 = loadRawOpenApiDocument({ rootDir: dir });
    expect(raw2.fromCache).toBe(false);
    const sub2 = expandPointerSubtree(raw2, '/paths/~1orders');
    expect(sub2.fromCache).toBe(false);
    expect(JSON.stringify(sub2.value)).toContain('Updated list v2');
  });

  it('invalidates subtreeCache when rawDocCache evicts an entry and its external $ref changes while evicted', () => {
    const prevMaxCached = process.env.OPENAPI_MCP_MAX_CACHED_SPECS;
    process.env.OPENAPI_MCP_MAX_CACHED_SPECS = '1';
    try {
      clearLazySpecCache();
      const dirA = createTempDir('openapi-evict-a-');
      const dirB = createTempDir('openapi-evict-b-');
      const extPath = join(dirA, 'ext.json');

      writeFileSync(extPath, JSON.stringify({ Item: { type: 'string', description: 'v1-ext' } }));
      writeFileSync(
        join(dirA, 'openapi.json'),
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Spec A', version: '1.0.0' },
          paths: {
            '/items': {
              get: {
                responses: {
                  '200': {
                    description: 'OK',
                    content: { 'application/json': { schema: { $ref: './ext.json#/Item' } } },
                  },
                },
              },
            },
          },
        }),
      );
      writeFileSync(
        join(dirB, 'openapi.json'),
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Spec B', version: '1.0.0' },
          paths: {},
        }),
      );

      // Load Spec A and populate its subtreeCache
      const rawA1 = loadRawOpenApiDocument({ rootDir: dirA });
      const subA1 = expandPointerSubtree(rawA1, '/paths/~1items');
      expect(JSON.stringify(subA1.value)).toContain('v1-ext');

      // Evict Spec A by loading Spec B with maxCachedSpecs=1
      loadRawOpenApiDocument({ rootDir: dirB });

      // Modify Spec A's external $ref while Spec A is evicted (entry file untouched)
      writeFileSync(extPath, JSON.stringify({ Item: { type: 'string', description: 'v2-ext-after-evict' } }));
      const future = new Date(Date.now() + 5_000);
      utimesSync(extPath, future, future);

      // Reload Spec A — must NOT serve stale subtree from before eviction
      const rawA2 = loadRawOpenApiDocument({ rootDir: dirA });
      expect(rawA2.fromCache).toBe(false);
      const subA2 = expandPointerSubtree(rawA2, '/paths/~1items');
      expect(subA2.fromCache).toBe(false);
      expect(JSON.stringify(subA2.value)).toContain('v2-ext-after-evict');
    } finally {
      if (prevMaxCached === undefined) delete process.env.OPENAPI_MCP_MAX_CACHED_SPECS;
      else process.env.OPENAPI_MCP_MAX_CACHED_SPECS = prevMaxCached;
      clearLazySpecCache();
    }
  });

  it('MCP server does not write telemetry logs under an untrusted rejected root', async () => {
    const allowedDir = createTempDir('openapi-allowed-');
    const untrustedDir = createTempDir('openapi-untrusted-');
    mkdirSync(join(untrustedDir, '.openapi-mcp'), { recursive: true });
    writeFileSync(
      join(allowedDir, 'openapi.yml'),
      "openapi: 3.0.3\ninfo:\n  title: Allowed\n  version: 1.0.0\npaths: {}\n",
    );

    const origEnv = process.env.OPENAPI_MCP_LOG_PATH;
    delete process.env.OPENAPI_MCP_LOG_PATH;
    const server = createOpenApiMcpServer({ defaultRootDir: allowedDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'openapi-p0-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: 'openapi_diagnostics',
        arguments: { root: untrustedDir },
      });
      expect(res.isError).toBe(true);
      expect(existsSync(join(untrustedDir, '.openapi-mcp', 'openapi-mcp.log'))).toBe(false);
    } finally {
      if (origEnv !== undefined) process.env.OPENAPI_MCP_LOG_PATH = origEnv;
      await client.close();
      await server.close();
    }
  });

  it('does not double-count usedBytes or pollute snapshots when lazy parseFile fails', () => {
    const prevMaxFiles = process.env.OPENAPI_MCP_MAX_SPEC_FILES;
    process.env.OPENAPI_MCP_MAX_SPEC_FILES = '2';
    try {
      const dir = createTempDir('openapi-lazy-parse-err-');
      const entryPath = join(dir, 'openapi.json');
      const badRefPath = join(dir, 'bad.json');

      const entryContent = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Budget Test', version: '1.0.0' },
        paths: {},
      });
      const badContent = '{ invalid json ' + 'x'.repeat(200);
      const fixedContent = JSON.stringify({ ok: true, pad: 'y'.repeat(180) });

      writeFileSync(entryPath, entryContent);
      writeFileSync(badRefPath, badContent);

      const raw = loadRawOpenApiDocument({ rootDir: dir });

      expect(() => raw.parseFile(badRefPath)).toThrow(/SPEC_PARSE_ERROR/);
      expect(() => raw.parseFile(badRefPath)).toThrow(/SPEC_PARSE_ERROR/);

      // Fixing the file and retrying must succeed without hitting SPEC_LIMIT from leaked snapshots.
      writeFileSync(badRefPath, fixedContent);
      expect(raw.parseFile(badRefPath)).toEqual({ ok: true, pad: 'y'.repeat(180) });
    } finally {
      if (prevMaxFiles === undefined) delete process.env.OPENAPI_MCP_MAX_SPEC_FILES;
      else process.env.OPENAPI_MCP_MAX_SPEC_FILES = prevMaxFiles;
      clearLazySpecCache();
    }
  });

  it('rescues spec-loader cache via sha256 when mtime changes without content changes', () => {
    clearSpecCache();
    const dir = createTempDir('openapi-sha256-rescue-');
    const specPath = join(dir, 'openapi.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Cache Rescue', version: '1.0.0' },
        paths: { '/ping': { get: { responses: { '200': { description: 'OK' } } } } },
      }),
    );

    const first = loadOpenApiSpec({ rootDir: dir });
    expect(first.fromCache).toBe(false);

    // Bump mtime without modifying file content.
    const future = new Date(Date.now() + 10_000);
    utimesSync(specPath, future, future);

    const second = loadOpenApiSpec({ rootDir: dir });
    expect(second.fromCache).toBe(true);
    clearSpecCache();
  });
});
