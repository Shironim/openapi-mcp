import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  clearLazySpecCache,
  expandPointerSubtree,
  loadRawOpenApiDocument,
} from '../src/engine/lazy-expander.js';
import {
  generateOperationExamples,
  generateSchemaExample,
  getMergedOperation,
} from '../src/engine/example-generator.js';
import { runSandboxQuery } from '../src/engine/query-sandbox.js';
import { diagnoseOpenApiSpec } from '../src/engine/spec-diagnostics.js';
import { diffOpenApiSpecs } from '../src/engine/spec-diff.js';
import { clearSpecCache } from '../src/engine/spec-loader.js';
import { runOpenApiMcpUpdate } from '../src/cli/update.js';
import { createOpenApiMcpServer } from '../src/mcp/server.js';
import { OpenApiTelemetry, computeOpenApiWorkspaceIdentity } from '../src/telemetry/telemetry.js';

const PROJECT_ROOT = resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractToolText(res: Awaited<ReturnType<Client['callTool']>>): string {
  const content = res.content as Array<{ text?: unknown }> | undefined;
  const first = content?.[0];
  if (!first || typeof first.text !== 'string') {
    throw new Error('Expected text content in CallToolResult');
  }
  return first.text;
}

beforeEach(() => {
  clearSpecCache();
  clearLazySpecCache();
});

afterEach(() => {
  clearSpecCache();
  clearLazySpecCache();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OpenAPI Runtime, Sandbox & Boundary Guards', () => {
  it('expandPointerSubtree traverses external $ref pathItems and resolves nested relative $refs against the target file', () => {
    const dir = createTempDir('openapi-p1-lazy-');
    mkdirSync(join(dir, 'paths'), { recursive: true });
    mkdirSync(join(dir, 'schemas'), { recursive: true });

    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Split Lazy API', version: '1.0.0' },
        paths: {
          '/orders': { $ref: './paths/orders.json' },
        },
      }),
    );
    writeFileSync(
      join(dir, 'paths/orders.json'),
      JSON.stringify({
        get: {
          operationId: 'listOrders',
          responses: {
            '200': {
              description: 'Order list',
              content: {
                'application/json': {
                  schema: { $ref: '../schemas/order.json#/Order' },
                },
              },
            },
          },
        },
      }),
    );
    const orderSchemaPath = join(dir, 'schemas/order.json');
    writeFileSync(
      orderSchemaPath,
      JSON.stringify({
        Order: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: { type: 'string' },
          },
        },
      }),
    );

    const raw1 = loadRawOpenApiDocument({ rootDir: dir });
    const getOp = expandPointerSubtree(raw1, '/paths/~1orders/get');
    expect(getOp.fromCache).toBe(false);
    const getVal = getOp.value as {
      operationId: string;
      responses: { '200': { content: { 'application/json': { schema: { properties: Record<string, unknown> } } } } };
    };
    expect(getVal.operationId).toBe('listOrders');
    expect(Object.keys(getVal.responses['200'].content['application/json'].schema.properties)).toEqual([
      'id',
      'status',
    ]);

    const schemaOnly = expandPointerSubtree(raw1, '/paths/~1orders/get/responses/200/content/application~1json/schema');
    expect((schemaOnly.value as { type: string }).type).toBe('object');

    // Editing the nested external schema file must invalidate both rawDocCache and subtreeCache
    writeFileSync(
      orderSchemaPath,
      JSON.stringify({
        Order: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            totalCents: { type: 'integer' },
          },
        },
      }),
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(orderSchemaPath, future, future);

    const raw2 = loadRawOpenApiDocument({ rootDir: dir });
    expect(raw2.fromCache).toBe(false);
    const getOp2 = expandPointerSubtree(raw2, '/paths/~1orders/get');
    expect(getOp2.fromCache).toBe(false);
    const getVal2 = getOp2.value as typeof getVal;
    expect(Object.keys(getVal2.responses['200'].content['application/json'].schema.properties)).toEqual([
      'id',
      'totalCents',
    ]);

    expect(() => expandPointerSubtree(raw2, '/paths/~1orders/post')).toThrow(/INVALID_POINTER/);
  });

  it('diffOpenApiSpecs handles allOf vs object, OAS 3.0/3.1 nullability, and 3.x schema additions/removals', () => {
    const baseAllOf = {
      openapi: '3.1.0',
      info: { title: 'Diff Test', version: '1.0' },
      paths: {
        '/users': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    allOf: [
                      { type: 'object', required: ['email'], properties: { email: { type: 'string' } } },
                      { type: 'object', properties: { name: { type: 'string', nullable: true } } },
                    ],
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      allOf: [
                        { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
                        { type: 'object', properties: { nickname: { type: 'string', nullable: true } } },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const targetFlatCompatible = {
      openapi: '3.1.0',
      info: { title: 'Diff Test', version: '1.1' },
      paths: {
        '/users': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['email'],
                    properties: {
                      email: { type: 'string' },
                      name: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['id'],
                      properties: {
                        id: { type: 'string' },
                        nickname: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const compatibleReport = diffOpenApiSpecs(baseAllOf, targetFlatCompatible);
    expect(compatibleReport.hasBreakingChanges).toBe(false);
    expect(compatibleReport.summary.totalChanges).toBe(0);

    // Nullability flips & allOf property removal
    const targetNullableAndPropertyChanges = {
      openapi: '3.1.0',
      info: { title: 'Diff Test', version: '2.0' },
      paths: {
        '/users': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['email'],
                    properties: {
                      email: { type: ['string', 'null'] }, // request became nullable -> non-breaking
                      name: { type: 'string' }, // request no longer nullable -> breaking
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['id'],
                      properties: {
                        id: { type: ['string', 'null'] }, // response became nullable -> breaking
                        // nickname removed -> RESPONSE_PROPERTY_REMOVED (breaking)
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const flippedReport = diffOpenApiSpecs(baseAllOf, targetNullableAndPropertyChanges);
    expect(flippedReport.hasBreakingChanges).toBe(true);
    expect(flippedReport.breaking.map((c) => c.code).sort()).toEqual([
      'REQUEST_NO_LONGER_NULLABLE',
      'RESPONSE_BECAME_NULLABLE',
      'RESPONSE_PROPERTY_REMOVED',
    ]);
    expect(flippedReport.nonBreaking.map((c) => c.code)).toEqual(['REQUEST_BECAME_NULLABLE']);

    // OpenAPI 3.x parameter & media-type schema additions/removals
    const baseSchemas = {
      openapi: '3.1.0',
      info: { title: 'Schemas', version: '1.0' },
      paths: {
        '/items': {
          post: {
            parameters: [
              { name: 'q', in: 'query', schema: { type: 'string' } },
              { name: 'tag', in: 'query' },
            ],
            requestBody: {
              content: {
                'application/json': { schema: { type: 'object' } },
                'text/plain': {},
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': { schema: { type: 'object' } },
                  'text/plain': {},
                },
              },
            },
          },
        },
      },
    };
    const targetSchemas = {
      openapi: '3.1.0',
      info: { title: 'Schemas', version: '2.0' },
      paths: {
        '/items': {
          post: {
            parameters: [
              { name: 'q', in: 'query' }, // REQUEST_SCHEMA_REMOVED (non-breaking)
              { name: 'tag', in: 'query', schema: { type: 'string' } }, // REQUEST_SCHEMA_ADDED (breaking)
            ],
            requestBody: {
              content: {
                'application/json': {}, // REQUEST_SCHEMA_REMOVED (non-breaking)
                'text/plain': { schema: { type: 'string' } }, // REQUEST_SCHEMA_ADDED (breaking)
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {}, // RESPONSE_SCHEMA_REMOVED (breaking)
                  'text/plain': { schema: { type: 'string' } }, // RESPONSE_SCHEMA_ADDED (non-breaking)
                },
              },
            },
          },
        },
      },
    };

    const schemaToggleReport = diffOpenApiSpecs(baseSchemas, targetSchemas);
    expect(schemaToggleReport.hasBreakingChanges).toBe(true);
    expect(schemaToggleReport.breaking.map((c) => `${c.code}:${c.location}`).sort()).toEqual([
      'REQUEST_SCHEMA_ADDED:parameters.query:tag.schema',
      'REQUEST_SCHEMA_ADDED:requestBody.text/plain.schema',
      'RESPONSE_SCHEMA_REMOVED:responses.200.application/json.schema',
    ]);
    expect(schemaToggleReport.nonBreaking.map((c) => `${c.code}:${c.location}`).sort()).toEqual([
      'REQUEST_SCHEMA_REMOVED:parameters.query:q.schema',
      'REQUEST_SCHEMA_REMOVED:requestBody.application/json.schema',
      'RESPONSE_SCHEMA_ADDED:responses.200.text/plain.schema',
    ]);
  });

  it('diagnoseOpenApiSpec honors OPENAPI_MCP_MAX_SPEC_BYTES, OPENAPI_MCP_MAX_SPEC_FILES, and OPENAPI_MCP_MAX_NODE_VISITS', () => {
    const dir = createTempDir('openapi-p1-limits-');
    const prevBytes = process.env.OPENAPI_MCP_MAX_SPEC_BYTES;
    const prevFiles = process.env.OPENAPI_MCP_MAX_SPEC_FILES;
    const prevVisits = process.env.OPENAPI_MCP_MAX_NODE_VISITS;

    try {
      // 1. maxSpecBytes (clamped min is 1024)
      writeFileSync(
        join(dir, 'bytes.json'),
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'A'.repeat(1500), version: '1.0' },
          paths: {},
        }),
      );
      process.env.OPENAPI_MCP_MAX_SPEC_BYTES = '1024';
      const byteLimited = diagnoseOpenApiSpec({ rootDir: dir, specPath: 'bytes.json' });
      expect(byteLimited.valid).toBe(false);
      expect(byteLimited.issues[0]?.code).toBe('SPEC_PARSE_ERROR');
      expect(byteLimited.issues[0]?.message).toContain('1024 bytes');
      delete process.env.OPENAPI_MCP_MAX_SPEC_BYTES;

      // 2. maxSpecFiles = 2 across external refs
      writeFileSync(join(dir, 'a.json'), JSON.stringify({ type: 'string' }));
      writeFileSync(join(dir, 'b.json'), JSON.stringify({ type: 'string' }));
      writeFileSync(
        join(dir, 'files.json'),
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Files', version: '1.0' },
          paths: {
            '/a': {
              get: {
                responses: {
                  '200': { description: 'OK', content: { 'application/json': { schema: { $ref: './a.json' } } } },
                  '400': { description: 'Err', content: { 'application/json': { schema: { $ref: './b.json' } } } },
                },
              },
            },
          },
        }),
      );
      process.env.OPENAPI_MCP_MAX_SPEC_FILES = '2';
      const fileLimited = diagnoseOpenApiSpec({ rootDir: dir, specPath: 'files.json' });
      expect(fileLimited.valid).toBe(false);
      expect(fileLimited.issues.some((i) => i.code === 'REF_PARSE_ERROR' && i.message.includes('At most 2 source files'))).toBe(true);
      delete process.env.OPENAPI_MCP_MAX_SPEC_FILES;

      // 3. maxNodeVisits (clamped min is 1000) stops traversal before reaching trailing broken $ref
      const props: Record<string, unknown> = {};
      for (let i = 0; i < 1200; i++) {
        props[`f${i}`] = { type: 'string' };
      }
      props['zzBroken'] = { $ref: '#/components/schemas/DoesNotExist' };
      writeFileSync(
        join(dir, 'visits.json'),
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Visits', version: '1.0' },
          paths: {},
          components: { schemas: { Huge: { type: 'object', properties: props } } },
        }),
      );

      process.env.OPENAPI_MCP_MAX_NODE_VISITS = '1000';
      const visitLimited = diagnoseOpenApiSpec({ rootDir: dir, specPath: 'visits.json' });
      expect(visitLimited.issues.some((i) => i.code === 'BROKEN_REF')).toBe(false);

      delete process.env.OPENAPI_MCP_MAX_NODE_VISITS;
      const fullVisit = diagnoseOpenApiSpec({ rootDir: dir, specPath: 'visits.json' });
      expect(fullVisit.issues.some((i) => i.code === 'BROKEN_REF')).toBe(true);
    } finally {
      if (prevBytes === undefined) delete process.env.OPENAPI_MCP_MAX_SPEC_BYTES;
      else process.env.OPENAPI_MCP_MAX_SPEC_BYTES = prevBytes;
      if (prevFiles === undefined) delete process.env.OPENAPI_MCP_MAX_SPEC_FILES;
      else process.env.OPENAPI_MCP_MAX_SPEC_FILES = prevFiles;
      if (prevVisits === undefined) delete process.env.OPENAPI_MCP_MAX_NODE_VISITS;
      else process.env.OPENAPI_MCP_MAX_NODE_VISITS = prevVisits;
    }
  });

  it('query sandbox helpers guard against Object.prototype key leakage', async () => {
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Proto', version: '1.0' },
      paths: {
        '/orders': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
              },
            },
          },
        },
      },
    };
    const metadata = {
      schemaUsages: {
        Order: [{ method: 'GET', path: '/orders', section: 'response:200' }],
      },
      sourceLocations: {
        '/paths/~1orders/get': { file: 'openapi.json', line: 5, col: 1 },
      },
    };

    expect((await runSandboxQuery(spec, "helpers.schemaRefs('toString')", { metadata })).value).toEqual([]);
    expect((await runSandboxQuery(spec, "helpers.schemaRefs('constructor')", { metadata })).value).toEqual([]);
    expect((await runSandboxQuery(spec, "helpers.schemaRefs('valueOf')", { metadata })).value).toEqual([]);
    expect((await runSandboxQuery(spec, "helpers.schemaRefs('Order')", { metadata })).value).toHaveLength(1);

    expect((await runSandboxQuery(spec, "helpers.op('GET', 'toString')", { metadata })).value).toBeNull();
    expect((await runSandboxQuery(spec, "helpers.op('toString', '/orders')", { metadata })).value).toBeNull();
    expect((await runSandboxQuery(spec, "helpers.example('GET', '/orders', 'toString')", { metadata })).value).toEqual({
      method: 'GET',
      path: '/orders',
      responses: {},
    });
  });

  it('runStdioServer drains in-flight async JSON-RPC responses on immediate stdin:end without dropping stdout', async () => {
    const dir = createTempDir('openapi-p1-stdio-');
    writeFileSync(
      join(dir, 'openapi.yml'),
      `openapi: "3.1.0"
info:
  title: Drain API
  version: "1.0.0"
paths:
  /ping:
    get:
      responses:
        "200":
          description: Pong
`,
    );

    const proc = Bun.spawn([process.execPath, 'run', 'src/index.ts', 'serve', '--root', dir], {
      cwd: PROJECT_ROOT,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const payload = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'drain-test', version: '1.0.0' },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'openapi_query', arguments: { code: 'Object.keys(spec.paths)' } },
      }),
    ].join('\n') + '\n';

    proc.stdin.write(payload);
    await proc.stdin.flush();
    await proc.stdin.end();

    const [exitCode, stdoutText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
    ]);

    expect(exitCode).toBe(0);
    const messages = stdoutText
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id?: number; result?: unknown });
    expect(messages.some((m) => m.id === 1)).toBe(true);
    const toolMsg = messages.find((m) => m.id === 2) as {
      id: number;
      result?: { content?: Array<{ text?: string }> };
    };
    expect(toolMsg).toBeDefined();
    expect(JSON.parse(toolMsg.result?.content?.[0]?.text ?? 'null')).toEqual(['/ping']);
  });

  it('runOpenApiMcpUpdate enforces fetch/body timeouts and restores Windows .old binary on renameSync failure', async () => {
    const dir = createTempDir('openapi-p1-update-');
    const binPath = join(dir, 'openapi-mcp.exe');
    writeFileSync(binPath, 'original-binary-v0');

    // 1. Timeout on checksums.txt fetch (abort signal or slow response)
    const slowChecksumFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch;

    await expect(
      runOpenApiMcpUpdate(
        { version: '9.9.9' },
        {
          execPath: binPath,
          entryPath: '/$bunfs/root/openapi-mcp',
          platform: 'linux',
          arch: 'x64',
          timeoutMs: 30,
          fetchFn: slowChecksumFetch,
        },
      ),
    ).rejects.toThrow(/Timed out after 30ms/i);

    // 2. Timeout on binary body read even when headers returned promptly
    const newBytes = Buffer.from('new-windows-binary-v9');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const slowBodyFetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/checksums.txt')) {
        return new Response(`${hash}  openapi-mcp-windows-x64.exe\n`, { status: 200 });
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
      } as unknown as Response;
    }) as typeof fetch;

    await expect(
      runOpenApiMcpUpdate(
        { version: '9.9.9' },
        {
          execPath: binPath,
          entryPath: '/$bunfs/root/openapi-mcp',
          platform: 'win32',
          arch: 'x64',
          timeoutMs: 30,
          fetchFn: slowBodyFetch,
        },
      ),
    ).rejects.toThrow(/Timed out after 30ms/i);

    // 3. Windows rollback when renameSync(tmpPath, execPath) throws after moving execPath -> oldPath
    const validFetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/checksums.txt')) {
        return new Response(`${hash}  openapi-mcp-windows-x64.exe\n`, { status: 200 });
      }
      return new Response(newBytes, { status: 200 });
    }) as typeof fetch;

    const fsReal = await import('node:fs');
    const failingWinFs: NonNullable<Parameters<typeof runOpenApiMcpUpdate>[1]>['fsOps'] = {
      writeFileSync: fsReal.writeFileSync,
      chmodSync: fsReal.chmodSync,
      unlinkSync: fsReal.unlinkSync,
      existsSync: fsReal.existsSync,
      renameSync: (from, to) => {
        if (String(from).includes('.tmp-') && String(to) === binPath) {
          throw new Error('EACCES: simulated Windows file lock');
        }
        fsReal.renameSync(from, to);
      },
    };

    await expect(
      runOpenApiMcpUpdate(
        { version: '9.9.9' },
        {
          execPath: binPath,
          entryPath: 'B:/~BUN/root/openapi-mcp.exe',
          platform: 'win32',
          arch: 'x64',
          fetchFn: validFetch,
          fsOps: failingWinFs,
        },
      ),
    ).rejects.toThrow(/simulated Windows file lock/);

    expect(existsSync(binPath)).toBe(true);
    expect(readFileSync(binPath, 'utf8')).toBe('original-binary-v0');
    expect(existsSync(`${binPath}.old`)).toBe(false);
    expect(existsSync(`${binPath}.tmp-${process.pid}`)).toBe(false);
  });

  it('server & resources canonicalize workspace roots, bound listRoots timeout, include rootDir in catalog, and list all templates', async () => {
    const dir = createTempDir('openapi-p1-mcp-');
    writeFileSync(
      join(dir, 'openapi.yml'),
      `openapi: "3.1.0"
info:
  title: Default Spec
  version: "1.0.0"
paths: {}
`,
    );
    writeFileSync(
      join(dir, 'custom.yml'),
      `openapi: "3.1.0"
info:
  title: Custom Spec
  version: "1.0.0"
paths:
  /custom:
    get:
      responses:
        "200":
          description: OK
`,
    );

    const server = createOpenApiMcpServer({
      defaultRootDir: join(dir, '.'),
      defaultSpecPath: 'custom.yml',
    });
    const client = new Client({ name: 'p1-mcp-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // Passing canonical root with trailing slash must still preserve defaultSpecPath ('custom.yml')
      const diagRes = await client.callTool({
        name: 'openapi_diagnostics',
        arguments: { workspace_path: `${dir}/` },
      });
      expect(diagRes.isError).toBeFalsy();
      expect(JSON.parse(extractToolText(diagRes)).specPath).toBe(join(realpathSync(dir), 'custom.yml'));

      const diagUriRes = await client.readResource({
        uri: `openapi://spec/diagnostics?workspace_path=${encodeURIComponent(`${dir}/`)}`,
      });
      expect(JSON.parse((diagUriRes.contents[0] as { text: string }).text).specPath).toBe(
        join(realpathSync(dir), 'custom.yml'),
      );

      // Catalog resource includes rootDir matching openapi_inspect(target: 'catalog')
      const catalogRes = await client.readResource({ uri: 'openapi://specs/catalog' });
      const catalogJson = JSON.parse((catalogRes.contents[0] as { text: string }).text);
      const inspectCatalogRes = await client.callTool({
        name: 'openapi_inspect',
        arguments: { target: 'catalog' },
      });
      const inspectCatalogJson = JSON.parse(extractToolText(inspectCatalogRes));
      expect(catalogJson.rootDir).toBe(realpathSync(dir));
      expect(catalogJson).toEqual(inspectCatalogJson);

      // Unknown URI lists all RESOURCE_TEMPLATES including endpoints/index and schemas/index templates
      await expect(client.readResource({ uri: 'openapi://unknown/resource' })).rejects.toThrow(
        /openapi:\/\/endpoints\/index\{\?workspace_path,spec_path\}.*openapi:\/\/schemas\/index\{\?workspace_path,spec_path\}/,
      );
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }

    // Empty workspace spec_not_found returns canonicalized workspaceRoot
    const emptyDir = createTempDir('openapi-p1-empty-');
    const emptyServer = createOpenApiMcpServer({ defaultRootDir: join(emptyDir, '.') });
    const emptyClient = new Client({ name: 'p1-empty-client', version: '1.0.0' });
    const [ect, est] = InMemoryTransport.createLinkedPair();
    await Promise.all([emptyServer.connect(est), emptyClient.connect(ect)]);
    try {
      const res = await emptyClient.readResource({ uri: 'openapi://endpoints/index' });
      const payload = JSON.parse((res.contents[0] as { text: string }).text);
      expect(payload.status).toBe('spec_not_found');
      expect(payload.workspaceRoot).toBe(realpathSync(emptyDir));
    } finally {
      await Promise.allSettled([emptyClient.close(), emptyServer.close()]);
    }

    // Stalled roots/list does not hang server indefinitely (bounded 2s timeout)
    const origCwd = process.cwd();
    process.chdir(dir);
    const stalledServer = createOpenApiMcpServer();
    const stalledClient = new Client(
      { name: 'stalled-roots-client', version: '1.0.0' },
      { capabilities: { roots: { listChanged: false } } },
    );
    stalledClient.setRequestHandler(ListRootsRequestSchema, () => new Promise(() => {}));
    const [sct, sst] = InMemoryTransport.createLinkedPair();
    await Promise.all([stalledServer.connect(sst), stalledClient.connect(sct)]);

    try {
      const started = performance.now();
      const tools = await stalledClient.callTool({
        name: 'openapi_inspect',
        arguments: { target: 'catalog' },
      });
      const elapsed = performance.now() - started;
      expect(tools.isError).toBeFalsy();
      expect(elapsed).toBeLessThan(4_500);
    } finally {
      process.chdir(origCwd);
      await Promise.allSettled([stalledClient.close(), stalledServer.close()]);
    }
  });

  it('telemetry.getSummary filters by days and workspace before slicing limit', () => {
    const dir = createTempDir('openapi-telemetry-filter-');
    const wsA = createTempDir('openapi-ws-a-');
    const wsB = createTempDir('openapi-ws-b-');
    const logPath = join(dir, 'openapi-mcp.log');
    const idA = computeOpenApiWorkspaceIdentity(wsA).workspace_id;
    const idB = computeOpenApiWorkspaceIdentity(wsB).workspace_id;
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();

    const makeEvent = (workspace_id: string, timestamp: string, duration_ms: number) =>
      JSON.stringify({
        event: 'tool_call_completed',
        tool: 'openapi_query',
        workspace_id,
        timestamp,
        duration_ms,
        metrics: { bytes_out: 100 },
      });

    // Put wsA's recent events BEFORE wsB's events, so slicing -limit before filtering would drop wsA
    const lines = [
      makeEvent(idA, oldIso, 50),
      makeEvent(idA, nowIso, 10),
      makeEvent(idA, nowIso, 20),
      makeEvent(idB, nowIso, 30),
      makeEvent(idB, nowIso, 40),
      makeEvent(idB, nowIso, 50),
    ];
    writeFileSync(logPath, `${lines.join('\n')}\n`);

    const prevLogPath = process.env.OPENAPI_MCP_LOG_PATH;
    process.env.OPENAPI_MCP_LOG_PATH = logPath;
    try {
      const summary = OpenApiTelemetry.getSummary({
        filterWorkspace: wsA,
        days: 1,
        limit: 2,
      });
      expect(summary.totalCalls).toBe(2);
      expect(summary.avgDurationMs).toBe(15);
    } finally {
      if (prevLogPath === undefined) delete process.env.OPENAPI_MCP_LOG_PATH;
      else process.env.OPENAPI_MCP_LOG_PATH = prevLogPath;
    }
  });

  it('runOpenApiMcpUpdate rejects invalid version formats before constructing download URLs', async () => {
    let fetched = false;
    const fakeFetch = (async () => {
      fetched = true;
      return new Response('should not be called', { status: 200 });
    }) as unknown as typeof fetch;

    for (const badVersion of ['../evil', '1.0.0/../../x', '1.0.0?foo=bar', 'not-a-semver', 'v1.2']) {
      await expect(
        runOpenApiMcpUpdate(
          { version: badVersion, check: false },
          {
            execPath: '/usr/local/bin/openapi-mcp',
            entryPath: '/$bunfs/root/openapi-mcp',
            fetchFn: fakeFetch,
          }
        )
      ).rejects.toThrow(/Invalid version format/);
    }
    expect(fetched).toBe(false);
  });

  it('host example-generator and QuickJS guest helpers produce identical output (including non-string tags)', async () => {
    const spec: Record<string, unknown> = {
      openapi: '3.1.0',
      info: { title: 'Parity Spec', version: '1.0.0' },
      security: [{ bearerAuth: [] }],
      paths: {
        '/orders/{id}': {
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'trace', in: 'header', schema: { type: 'string' } },
          ],
          post: {
            operationId: 'createOrder',
            summary: 'Create order',
            tags: ['orders', 42, null, { bad: true }, 'billing'],
            deprecated: true,
            parameters: [
              { name: 'trace', in: 'header', required: true, schema: { type: 'string', minLength: 10 } },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    allOf: [
                      {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid', readOnly: true },
                          secret: { type: 'string', writeOnly: true, minLength: 8 },
                          email: { type: 'string', format: 'email' },
                          qty: { type: 'integer', exclusiveMinimum: 2, maximum: 10 },
                        },
                      },
                      {
                        type: 'object',
                        properties: {
                          note: { anyOf: [{ type: 'null' }, { type: 'string', default: 'rush' }] },
                          tuple: { type: 'array', prefixItems: [{ type: 'boolean' }, { type: 'number', minimum: 1.5 }] },
                          self: '[Circular: #/components/schemas/Order]',
                        },
                      },
                    ],
                  },
                },
              },
            },
            responses: {
              '201': {
                content: {
                  'application/vnd.api+json': {
                    schema: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid', readOnly: true },
                        secret: { type: 'string', writeOnly: true },
                        createdAt: { type: 'string', format: 'date-time' },
                        items: { type: 'array', minItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
                      },
                    },
                  },
                },
              },
              '400': {
                content: {
                  'application/json': {
                    example: { error: 'bad_request' },
                  },
                },
              },
            },
          },
        },
      },
    };

    const sourceLocations = {
      '/paths/~1orders~1{id}/post': { file: 'openapi.yaml', line: 12, col: 5 },
    };

    const hostOp = getMergedOperation(spec, 'post', '/orders/{id}', sourceLocations);
    const guestOp = (
      await runSandboxQuery(spec, 'helpers.op("post", "/orders/{id}")', {
        metadata: { sourceLocations },
      })
    ).value;
    expect(guestOp).toEqual(hostOp);
    expect(hostOp?.tags).toEqual(['orders', 'billing']);

    const hostExamples = generateOperationExamples(spec, 'POST', '/orders/{id}');
    const guestExamples = (
      await runSandboxQuery(spec, 'helpers.example("POST", "/orders/{id}")')
    ).value;
    expect(guestExamples).toEqual(hostExamples);

    const hostSingleStatus = generateOperationExamples(spec, 'POST', '/orders/{id}', '201');
    const guestSingleStatus = (
      await runSandboxQuery(spec, 'helpers.example("POST", "/orders/{id}", "201")')
    ).value;
    expect(guestSingleStatus).toEqual(hostSingleStatus);

    const standaloneSchema = {
      type: ['null', 'object'],
      properties: {
        ro: { type: 'string', readOnly: true },
        wo: { type: 'string', writeOnly: true },
        ip: { type: 'string', format: 'ipv4' },
      },
    };
    const opts = { includeReadOnly: false, includeWriteOnly: true };
    const hostSchemaEx = generateSchemaExample(standaloneSchema, opts);
    const guestSchemaEx = (
      await runSandboxQuery(
        spec,
        `helpers.example(${JSON.stringify(standaloneSchema)}, ${JSON.stringify(opts)})`
      )
    ).value;
    expect(guestSchemaEx).toEqual(hostSchemaEx);
  });

  it('keeps defaulted offset optional in openapi_inspect inputSchema', async () => {
    const { OPENAPI_TOOLS } = await import('../src/mcp/server.js');
    const inspectTool = OPENAPI_TOOLS.find((t) => t.name === 'openapi_inspect');
    expect(inspectTool).toBeDefined();
    const required = (inspectTool?.inputSchema as { required?: string[] } | undefined)?.required ?? [];
    expect(required).not.toContain('offset');
  });
});
