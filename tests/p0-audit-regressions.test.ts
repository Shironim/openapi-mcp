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
import { diffOpenApiSpecs } from '../src/engine/spec-diff.js';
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

describe('openapi-mcp P0 audit regressions', () => {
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

  it('diffOpenApiSpecs detects breaking response schema changes in Swagger 2.0 specs', () => {
    const base = {
      swagger: '2.0',
      info: { title: 'Legacy', version: '1.0.0' },
      paths: {
        '/products': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                schema: {
                  type: 'object',
                  required: ['id', 'inStock'],
                  properties: { id: { type: 'string' }, inStock: { type: 'boolean' } },
                },
              },
            },
          },
        },
      },
    };
    const target = {
      swagger: '2.0',
      info: { title: 'Legacy', version: '2.0.0' },
      paths: {
        '/products': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                schema: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    };

    const report = diffOpenApiSpecs(base, target);
    expect(report.hasBreakingChanges).toBe(true);
    expect(report.breaking.map((b) => b.code)).toContain('RESPONSE_PROPERTY_REMOVED');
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
});
