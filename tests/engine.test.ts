import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_MAX_BYTES,
  buildEndpointIndex,
  buildRawEndpointSummary,
  buildSchemaIndex,
  clearLazySpecCache,
  clearSpecCache,
  diagnoseOpenApiSpec,
  diffOpenApiSpecs,
  enforceByteBudget,
  expandPointerSubtree,
  generateOperationExamples,
  generateSchemaExample,
  getMergedOperation,
  loadOpenApiSpec,
  loadRawOpenApiDocument,
  runSandboxQuery,
  scanWorkspaceSpecs,
  searchEndpoints,
  searchSchemas,
} from '../src/engine/index';
import { resolveSpecLimits } from '../src/engine/spec-loader';

const tempDirs: string[] = [];

function createWorkspace(): {
  root: string;
  write: (relPath: string, content: string) => string;
} {
  const root = mkdtempSync(join(tmpdir(), 'openapi-mcp-engine-'));
  tempDirs.push(root);
  const write = (relPath: string, content: string) => {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    return full;
  };
  return { root, write };
}

beforeEach(() => {
  clearSpecCache();
});

afterEach(() => {
  clearSpecCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Core Engine — OpenAPI Spec Loader & Security Guards', () => {
  it('resolves circular $ref (self, mutual, and cross-file) with markers while preserving DAG reuse', () => {
    const { root, write } = createWorkspace();
    write(
      'schemas/cyclic.yml',
      `
CyclicA:
  type: object
  properties:
    back:
      $ref: '../openapi.yml#/components/schemas/HostCyclic'
`
    );
    write(
      'openapi.yml',
      `
openapi: "3.1.0"
info:
  title: Circular API
  version: "1.0.0"
paths:
  /tree:
    get:
      summary: Get tree
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/TreeNode"
components:
  schemas:
    Address:
      type: object
      properties:
        city:
          type: string
    Customer:
      type: object
      properties:
        billingAddress:
          $ref: "#/components/schemas/Address"
        shippingAddress:
          $ref: "#/components/schemas/Address"
    TreeNode:
      type: object
      properties:
        id:
          type: string
        children:
          type: array
          items:
            $ref: "#/components/schemas/TreeNode"
    ErrorEnvelope:
      type: object
      properties:
        code:
          type: string
        cause:
          $ref: "#/components/schemas/ErrorDetail"
    ErrorDetail:
      type: object
      properties:
        message:
          type: string
        nested:
          $ref: "#/components/schemas/ErrorEnvelope"
    HostCyclic:
      type: object
      properties:
        next:
          $ref: "./schemas/cyclic.yml#/CyclicA"
`
    );

    const loaded = loadOpenApiSpec({ rootDir: root });
    const spec = loaded.spec as any;

    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.paths['/tree'].get)).toBe(true);

    // Self-circular ref replaced cleanly
    const treeSchema = spec.paths['/tree'].get.responses['200'].content['application/json'].schema;
    expect(treeSchema.properties.id.type).toBe('string');
    expect(treeSchema.properties.children.items).toBe('[Circular: #/components/schemas/TreeNode]');

    // Direct schema node in components also guarded
    expect(spec.components.schemas.TreeNode.properties.children.items).toBe(
      '[Circular: #/components/schemas/TreeNode]'
    );

    // Mutual circular ref guarded
    expect(spec.components.schemas.ErrorEnvelope.properties.cause.properties.nested).toBe(
      '[Circular: #/components/schemas/ErrorEnvelope]'
    );

    // Cross-file circular ref guarded
    expect(spec.components.schemas.HostCyclic.properties.next.properties.back).toBe(
      '[Circular: ../openapi.yml#/components/schemas/HostCyclic]'
    );

    // Diamond DAG reuse works completely without false circular marker
    expect(spec.components.schemas.Customer.properties.billingAddress.properties.city.type).toBe('string');
    expect(spec.components.schemas.Customer.properties.shippingAddress.properties.city.type).toBe('string');
  });

  it('resolves multi-file relative $ref and rejects path traversal, remote refs, and escaping symlinks', () => {
    const { root, write } = createWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), 'openapi-mcp-outside-'));
    tempDirs.push(outsideDir);
    const outsideSecret = join(outsideDir, 'secret.yml');
    writeFileSync(outsideSecret, 'Secret:\n  type: string\n', 'utf8');

    write(
      'schemas/common.yml',
      `
TraceMeta:
  type: object
  properties:
    requestId:
      type: string
`
    );
    write(
      'schemas/errors.yml',
      `
ProblemDetails:
  type: object
  required: [type, title, status]
  properties:
    type:
      type: string
    title:
      type: string
    status:
      type: integer
    meta:
      $ref: "./common.yml#/TraceMeta"
`
    );
    write(
      'openapi.yml',
      `
openapi: "3.0.3"
info:
  title: Orders API
  version: "1.0.0"
paths:
  /orders:
    post:
      summary: Create order
      responses:
        "201":
          description: Created
        "422":
          description: Validation error
          content:
            application/problem+json:
              schema:
                $ref: "./schemas/errors.yml#/ProblemDetails"
                description: Overridden validation problem
`
    );

    const loaded = loadOpenApiSpec({ rootDir: root });
    const schema422 = (loaded.spec as any).paths['/orders'].post.responses['422'].content[
      'application/problem+json'
    ].schema;
    expect(schema422.properties.status.type).toBe('integer');
    expect(schema422.properties.meta.properties.requestId.type).toBe('string');
    expect(schema422.description).toBe('Overridden validation problem');

    // Reject path traversal in explicit specPath
    expect(() =>
      loadOpenApiSpec({ rootDir: root, specPath: `../${outsideDir.split('/').pop()}/secret.yml` })
    ).toThrow(/PATH_TRAVERSAL_DENIED/);

    // Reject path traversal inside $ref
    write(
      'traversal.yml',
      `
openapi: "3.0.3"
info:
  title: Traversal
  version: "1.0.0"
paths: {}
components:
  schemas:
    Leak:
      $ref: "../../etc/passwd"
`
    );
    expect(() => loadOpenApiSpec({ rootDir: root, specPath: 'traversal.yml' })).toThrow(
      /PATH_TRAVERSAL_DENIED/
    );

    // Reject remote $ref
    write(
      'remote.yml',
      `
openapi: "3.0.3"
info:
  title: Remote
  version: "1.0.0"
paths: {}
components:
  schemas:
    Remote:
      $ref: "https://example.com/schema.json"
`
    );
    expect(() => loadOpenApiSpec({ rootDir: root, specPath: 'remote.yml' })).toThrow(
      /REMOTE_REF_DENIED/
    );

    // Reject symlink escaping workspace root (both direct specPath and via $ref)
    const symlinkTarget = join(root, 'escape-link.yml');
    symlinkSync(outsideSecret, symlinkTarget);
    expect(() => loadOpenApiSpec({ rootDir: root, specPath: 'escape-link.yml' })).toThrow(
      /PATH_TRAVERSAL_DENIED/
    );

    write(
      'symlink-ref.yml',
      `
openapi: "3.0.3"
info:
  title: Symlink Ref
  version: "1.0.0"
paths: {}
components:
  schemas:
    Leak:
      $ref: "./escape-link.yml#/Secret"
`
    );
    expect(() => loadOpenApiSpec({ rootDir: root, specPath: 'symlink-ref.yml' })).toThrow(
      /PATH_TRAVERSAL_DENIED/
    );
  });

  it('automatically invalidates freshness cache when root spec or referenced files change', () => {
    const { root, write } = createWorkspace();
    write(
      'schemas/errors.yml',
      `
ApiError:
  type: object
  properties:
    code:
      type: string
`
    );
    write(
      'openapi.json',
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Cache Test', version: '1.0.0' },
        paths: {
          '/ping': {
            get: {
              summary: 'Ping',
              responses: {
                '200': { description: 'Pong' },
                '500': {
                  description: 'Internal error',
                  content: {
                    'application/json': {
                      schema: { $ref: './schemas/errors.yml#/ApiError' },
                    },
                  },
                },
              },
            },
          },
        },
      })
    );

    const first = loadOpenApiSpec({ rootDir: root });
    expect(first.fromCache).toBe(false);
    expect((first.spec as any).info.version).toBe('1.0.0');

    const second = loadOpenApiSpec({ rootDir: root });
    expect(second.fromCache).toBe(true);
    expect(second.spec).toBe(first.spec);

    // Edit referenced external file -> cache must invalidate
    write(
      'schemas/errors.yml',
      `
ApiError:
  type: object
  properties:
    code:
      type: string
    retryable:
      type: boolean
`
    );
    const third = loadOpenApiSpec({ rootDir: root });
    expect(third.fromCache).toBe(false);
    expect(third.cacheKey).not.toBe(first.cacheKey);
    const errSchema = (third.spec as any).paths['/ping'].get.responses['500'].content['application/json']
      .schema;
    expect(errSchema.properties.retryable.type).toBe('boolean');

    // Edit root spec -> cache must invalidate
    write(
      'openapi.json',
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Cache Test', version: '2.0.0' },
        paths: {
          '/ping': {
            get: {
              summary: 'Ping v2',
              responses: {
                '200': { description: 'Pong' },
              },
            },
          },
        },
      })
    );
    const fourth = loadOpenApiSpec({ rootDir: root });
    expect(fourth.fromCache).toBe(false);
    expect((fourth.spec as any).info.version).toBe('2.0.0');
  });

  it('keeps OpenAPI 3.1 assertions, resolves empty pointer keys, and preserves literal examples', async () => {
    const { root, write } = createWorkspace();
    write('values.json', JSON.stringify({ '': { type: 'string', minLength: 5 } }));
    const literal = { $ref: 'application-data' };
    write('openapi.json', JSON.stringify({
      openapi: '3.1.0',
      components: { schemas: {
        Name: { $ref: './values.json#/', minLength: 1, description: 'Name', examples: [literal] },
      } },
    }));
    const { spec } = loadOpenApiSpec({ rootDir: root });
    expect((await runSandboxQuery(spec, 'spec.components.schemas.Name')).value).toEqual({
      examples: [literal],
      description: 'Name',
      minLength: 1,
      allOf: [{ type: 'string', minLength: 5 }],
    });
  });

  it('refreshes the cache when a reference symlink is retargeted within the workspace', async () => {
    const { root, write } = createWorkspace();
    write('openapi.json', JSON.stringify({ openapi: '3.1.0', components: {
      schemas: { Example: { $ref: './current.json' } },
    } }));
    write('first.json', '{"type":"string"}');
    write('second.json', '{"type":"integer"}');
    const link = join(root, 'current.json');
    symlinkSync('first.json', link, 'file');
    const before = loadOpenApiSpec({ rootDir: root });
    unlinkSync(link);
    symlinkSync('second.json', link, 'file');
    const after = loadOpenApiSpec({ rootDir: root });
    expect(after.fromCache).toBe(false);
    expect(after.cacheKey).not.toBe(before.cacheKey);
    expect((await runSandboxQuery(after.spec, 'spec.components.schemas.Example.type')).value).toBe('integer');
  });
});

describe('Core Engine — Index Builder, Read-Only Sandbox & Byte Budget', () => {
  it('builds compact endpoint index listing all 2xx/4xx/5xx codes and missing error contract warnings', () => {
    const index = buildEndpointIndex({
      openapi: '3.1.0',
      info: { title: 'Billing API', version: '1.2.0' },
      paths: {
        '/invoices': {
          get: {
            summary: 'List invoices',
            responses: {
              '500': { description: 'Server error' },
              '200': { description: 'OK' },
              '401': { description: 'Unauthorized' },
              '400': { description: 'Bad request' },
            },
          },
          post: {
            operationId: 'createInvoice',
            responses: {
              '201': { description: 'Created' },
              default: { description: 'Fallback' },
            },
          },
        },
      },
    });

    expect(index.totalEndpoints).toBe(2);
    expect(index.endpoints[0]?.errorBodies['401']).toEqual({ schemaMediaTypes: [] });
    expect(index.endpointsWithErrorContracts).toBe(1);
    expect(index.endpointsMissingErrorContracts).toEqual(['POST /invoices']);
    expect(index.lines[0]).toBe('GET /invoices — List invoices — [200, 400, 401, 500]');
    expect(index.lines[1]).toBe('POST /invoices — createInvoice — [201, default]');
    expect(index.endpoints[1]?.errorStatusCodes).toEqual([]);
    expect(index.endpoints[1]?.operationId).toBe('createInvoice');
  });

  it('executes valid read-only queries while blocking ambient globals, escapes, mutations, and infinite loops', async () => {
    const spec = Object.freeze({
      openapi: '3.1.0',
      info: Object.freeze({ title: 'Safe API', version: '1.0.0' }),
      paths: Object.freeze({
        '/jobs': Object.freeze({
          post: Object.freeze({
            responses: Object.freeze({
              '202': Object.freeze({ description: 'Accepted' }),
              '422': Object.freeze({ description: 'Unprocessable' }),
            }),
          }),
        }),
      }),
      components: Object.freeze({
        schemas: Object.freeze({
          Job: Object.freeze({
            properties: Object.freeze({
              process: Object.freeze({ type: 'string' }),
              import: Object.freeze({ type: 'boolean' }),
            }),
          }),
        }),
      }),
    });

    // Expression query
    const res1 = await runSandboxQuery(spec, "Object.keys(spec.paths['/jobs'].post.responses)");
    expect(res1.value).toEqual(['202', '422']);

    // Arrow function query
    const res2 = await runSandboxQuery(spec, '(s) => s.info.title');
    expect(res2.value).toBe('Safe API');

    // Multi-statement query
    const res3 = await runSandboxQuery(
      spec,
      'const codes = Object.keys(spec.paths["/jobs"].post.responses); return codes.filter(c => c.startsWith("4"));'
    );
    expect(res3.value).toEqual(['422']);

    // Legitimate OpenAPI schema property names & regex filters matching blocked bare globals (.process / .import)
    const res4 = await runSandboxQuery(spec, 'spec.components.schemas.Job.properties');
    expect(res4.value).toEqual({
      process: { type: 'string' },
      import: { type: 'boolean' },
    });
    const res5 = await runSandboxQuery(
      spec,
      "Object.keys(spec.paths).filter(p => !/\\/import/.test(p))"
    );
    expect(res5.value).toEqual(['/jobs']);

    // Reject dangerous globals & escape primitives
    for (const badCode of [
      'process.env',
      'Bun.env',
      'require("node:fs")',
      'fetch("https://example.com")',
      'import("node:fs")',
      'import("node:fs"); 123',
      'eval("1+1")',
      'Function("return 1")()',
      'spec.constructor.constructor("return process")()',
      'globalThis.process',
      'spec.__proto__',
    ]) {
      await expect(runSandboxQuery(spec, badCode)).rejects.toThrow(/SANDBOX_FORBIDDEN_API/);
    }

    // Reject async/Promise results
    await expect(runSandboxQuery(spec, 'Promise.resolve(123)')).rejects.toThrow(/SANDBOX_ASYNC_FORBIDDEN/);

    // Mutation fails and never mutates original spec
    await expect(runSandboxQuery(spec, 'spec.info.title = "hacked"; return spec.info.title;')).rejects.toThrow(
      /SANDBOX_RUNTIME_ERROR/
    );
    expect(spec.info.title).toBe('Safe API');

    // Infinite loop strictly terminated within timeout
    const t0 = performance.now();
    await expect(runSandboxQuery(spec, 'while (true) {}', { timeoutMs: 120 })).rejects.toThrow(
      /SANDBOX_TIMEOUT/
    );
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1500);
    expect((await runSandboxQuery(spec, 'spec.info.title')).value).toBe('Safe API');
  });

  it('enforces response byte budget with actionable narrowing hints when output is too large', () => {
    const small = enforceByteBudget({ status: 'ok', codes: [200, 400] });
    expect(small.ok).toBe(true);
    expect(small.truncated).toBe(false);
    expect(small.maxBytes).toBe(DEFAULT_MAX_BYTES);

    const bigSpec = {
      paths: Object.fromEntries(
        Array.from({ length: 120 }, (_, i) => [
          `/resource-${i}`,
          {
            get: {
              summary: `Endpoint ${i} with verbose payload description `.repeat(4),
              responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } },
            },
          },
        ])
      ),
      components: { schemas: { ProblemDetails: { type: 'object' } } },
    };

    const bigResult = enforceByteBudget(bigSpec);
    expect(bigResult.ok).toBe(false);
    if (!bigResult.ok) {
      expect(bigResult.truncated).toBe(true);
      expect(bigResult.byteLength).toBeGreaterThan(DEFAULT_MAX_BYTES);
      expect(bigResult.errorPayload.error).toBe('RESPONSE_BUDGET_EXCEEDED');
      expect(bigResult.errorPayload.summary.availableKeys).toEqual(['paths', 'components']);
      expect(bigResult.errorPayload.hint).toContain('Narrow your request');
      expect(bigResult.errorPayload.examples.length).toBeGreaterThan(0);
    }
  });

  it('bounds guest result transfer and reads caller-owned documents fresh', async () => {
    const spec = { info: { title: 'First' } };
    expect((await runSandboxQuery(spec, 'spec.info.title')).value).toBe('First');
    spec.info.title = 'Second';
    expect((await runSandboxQuery(spec, 'spec.info.title')).value).toBe('Second');
    await expect(runSandboxQuery(spec, '"a".repeat(1100000)', { timeoutMs: 1000 })).rejects.toThrow(/SANDBOX_LIMIT/);
  });

  it('skips unreadable directories (EACCES) and default ignored folders during catalog scan', () => {
    const { root, write } = createWorkspace();
    write('services/orders/openapi.yml', 'openapi: "3.1.0"\ninfo:\n  title: Orders\n  version: "1"\npaths: {}\n');
    write('vendor/pkg/openapi.yml', 'openapi: "3.1.0"\ninfo:\n  title: Ignored\n  version: "1"\npaths: {}\n');
    write('dist/openapi.json', '{"openapi":"3.1.0"}');
    const lockedDir = join(root, 'locked-volume');
    mkdirSync(lockedDir, { recursive: true });
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(lockedDir, 0o000);
    }
    try {
      const catalog = scanWorkspaceSpecs(root);
      expect(catalog.specPaths).toEqual(['services/orders/openapi.yml']);
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        expect(catalog.skippedDirCount).toBe(1);
        expect(catalog.skippedDirs).toEqual(['locked-volume']);
      }
    } finally {
      if (process.platform !== 'win32') {
        chmodSync(lockedDir, 0o755);
      }
    }
  });

  it('invalidates warm cache cleanly when a referenced file is deleted and reports MissingReferenceError', () => {
    const { root, write } = createWorkspace();
    const errFile = write('schemas/err.yml', 'Err:\n  type: object\n  properties:\n    msg:\n      type: string\n');
    write(
      'openapi.yml',
      `openapi: "3.1.0"
info:
  title: Warm Delete
  version: "1.0.0"
paths:
  /ping:
    get:
      responses:
        "500":
          description: Error
          content:
            application/json:
              schema:
                $ref: "./schemas/err.yml#/Err"
`
    );
    expect(loadOpenApiSpec({ rootDir: root }).fromCache).toBe(false);
    expect(loadOpenApiSpec({ rootDir: root }).fromCache).toBe(true);
    unlinkSync(errFile);
    expect(() => loadOpenApiSpec({ rootDir: root })).toThrow(/REF_FILE_NOT_FOUND/);
  });

  it('tracks YAML source locations, schema index reverse references, security, and search filters', async () => {
    const { root, write } = createWorkspace();
    write(
      'openapi.yml',
      `openapi: "3.1.0"
info:
  title: Shop API
  version: "2.0.0"
security:
  - bearerAuth: []
paths:
  /orders/{orderId}:
    parameters:
      - name: orderId
        in: path
        required: true
        schema:
          type: string
          format: uuid
    get:
      operationId: getOrder
      tags: [Orders]
      summary: Get an order
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Order"
        "404":
          description: Not found
          content:
            application/problem+json:
              schema:
                $ref: "#/components/schemas/Problem"
  /health:
    get:
      summary: Public health
      security: []
      deprecated: true
      responses:
        "200":
          description: OK
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
  schemas:
    Order:
      type: object
      required: [id, customer]
      properties:
        id:
          type: string
          format: uuid
        customer:
          $ref: "#/components/schemas/Customer"
    Customer:
      type: object
      required: [email]
      properties:
        email:
          type: string
          format: email
    Problem:
      type: object
      required: [title, status]
      properties:
        title:
          type: string
        status:
          type: integer
    UnusedModel:
      type: object
      properties:
        note:
          type: string
`
    );

    const loaded = loadOpenApiSpec({ rootDir: root });
    const epIndex = buildEndpointIndex(loaded.spec, loaded.specPath, loaded.sourceLocations);
    expect(epIndex.tags).toEqual(['Orders']);
    const getOrder = epIndex.endpoints.find((e) => e.operationId === 'getOrder')!;
    expect(getOrder.security).toEqual(['bearerAuth']);
    expect(getOrder.sourceLocation?.file).toBe('openapi.yml');
    expect(getOrder.sourceLocation?.line).toBeGreaterThan(10);

    const health = epIndex.endpoints.find((e) => e.path === '/health')!;
    expect(health.deprecated).toBe(true);
    expect(health.security).toEqual([]);

    expect(searchEndpoints(epIndex.endpoints, { method: 'GET', pathPrefix: '/orders', offset: 0, limit: 10 }).totalMatches).toBe(1);
    expect(searchEndpoints(epIndex.endpoints, { missingErrorContracts: true, offset: 0, limit: 10 }).totalMatches).toBe(1);

    const schemaIdx = buildSchemaIndex(loaded.spec, loaded.specPath, loaded.sourceLocations, loaded.schemaUsages);
    expect(schemaIdx.totalSchemas).toBe(4);
    expect(schemaIdx.unusedSchemas).toEqual(['UnusedModel']);
    const customer = schemaIdx.schemas.find((s) => s.name === 'Customer')!;
    expect(customer.usedBy).toEqual(['GET /orders/{orderId} (response:200)']);
    expect(customer.sourceLocation?.line).toBeGreaterThan(40);
    expect(searchSchemas(schemaIdx.schemas, { unusedOnly: true, offset: 0, limit: 10 }).schemas.map((s) => s.name)).toEqual(['UnusedModel']);

    // Merged operation & deterministic example generator
    const mergedOp = getMergedOperation(loaded.spec, 'GET', '/orders/{orderId}', loaded.sourceLocations)!;
    expect(mergedOp.parameters).toHaveLength(1);
    expect(mergedOp.security).toEqual([{ bearerAuth: [] }]);

    const examples = generateOperationExamples(loaded.spec, 'GET', '/orders/{orderId}', '200')!;
    expect(examples.responses['200']?.example).toEqual({
      id: '00000000-0000-4000-8000-000000000000',
      customer: { email: 'user@example.com' },
    });

    // Circular marker safety in example generator
    expect(generateSchemaExample({ type: 'object', properties: { self: '[Circular: #/Node]' } })).toEqual({ self: null });

    // Sandbox helpers parity
    const helperRes = (await runSandboxQuery(loaded.spec, "helpers.example('GET', '/orders/{orderId}', '200')", {
      metadata: { sourceLocations: loaded.sourceLocations, schemaUsages: loaded.schemaUsages },
    })).value as any;
    expect(helperRes.responses['200'].example.customer.email).toBe('user@example.com');

    const refsRes = (await runSandboxQuery(loaded.spec, "helpers.schemaRefs('Customer')", {
      metadata: { sourceLocations: loaded.sourceLocations, schemaUsages: loaded.schemaUsages },
    })).value as any;
    expect(refsRes).toEqual([{ method: 'GET', path: '/orders/{orderId}', section: 'response:200' }]);

    const metaRes = (await runSandboxQuery(loaded.spec, 'helpers.meta()', {
      metadata: {
        sourceLocations: loaded.sourceLocations,
        schemaUsages: loaded.schemaUsages,
        specMeta: { specPath: 'openapi.yml', rootDir: '/repo', title: 'Test', version: '1.0.0', openapiVersion: '3.1.0' },
      },
    })).value as any;
    expect(metaRes).toEqual({
      specPath: 'openapi.yml',
      rootDir: '/repo',
      title: 'Test',
      version: '1.0.0',
      openapiVersion: '3.1.0',
    });
  });

  it('diagnoses multiple contract issues in one pass without failing on the first broken $ref', () => {
    const { root, write } = createWorkspace();
    write(
      'openapi.yml',
      `openapi: "3.1.0"
info:
  title: Broken API
  version: "1.0.0"
paths:
  /orders/{orderId}:
    get:
      operationId: dupOp
      security:
        - ghostAuth: []
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                $ref: "./missing-a.yml#/Order"
        "400":
          description: Bad request without schema
  /items:
    get:
      operationId: dupOp
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DoesNotExist"
`
    );

    const report = diagnoseOpenApiSpec({ rootDir: root });
    expect(report.valid).toBe(false);
    const codes = new Set(report.issues.map((i) => i.code));
    expect(codes.has('BROKEN_REF')).toBe(true);
    expect(report.issues.filter((i) => i.code === 'BROKEN_REF').length).toBe(2);
    expect(codes.has('DUPLICATE_OPERATION_ID')).toBe(true);
    expect(codes.has('UNDECLARED_PATH_PARAMETER')).toBe(true);
    expect(codes.has('UNKNOWN_SECURITY_SCHEME')).toBe(true);
    expect(codes.has('MISSING_ERROR_CONTRACT')).toBe(true);
    expect(codes.has('ERROR_RESPONSE_MISSING_SCHEMA')).toBe(true);
  });

  it('classifies breaking vs non-breaking changes accurately in diffOpenApiSpecs', () => {
    const base = {
      openapi: '3.1.0',
      info: { title: 'API', version: '1.0' },
      paths: {
        '/orders': {
          post: {
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['sku'],
                    properties: {
                      sku: { type: 'string' },
                      note: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: {
              '201': {
                description: 'Created',
                content: {
                  'application/json': {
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
        },
        '/legacy': {
          get: { responses: { '200': { description: 'OK' } } },
        },
      },
    };

    const target = {
      openapi: '3.1.0',
      info: { title: 'API', version: '2.0' },
      paths: {
        '/orders': {
          post: {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['sku', 'qty'],
                    properties: {
                      sku: { type: 'string' },
                      note: { type: 'string' },
                      qty: { type: 'integer' },
                      coupon: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: {
              '201': {
                description: 'Created',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['id'],
                      properties: {
                        id: { type: 'integer' },
                        createdAt: { type: 'string' },
                      },
                    },
                  },
                },
              },
              '422': { description: 'Validation error' },
            },
          },
        },
        '/v2/health': {
          get: { responses: { '200': { description: 'OK' } } },
        },
      },
    };

    const diff = diffOpenApiSpecs(base as any, target as any, { base: 'v1.yml', target: 'v2.yml' });
    expect(diff.hasBreakingChanges).toBe(true);
    expect(diff.summary.removedEndpoints).toBe(1);
    expect(diff.summary.addedEndpoints).toBe(1);
    const breakingCodes = new Set(diff.breaking.map((c) => c.code));
    expect(breakingCodes.has('ENDPOINT_REMOVED')).toBe(true);
    expect(breakingCodes.has('REQUEST_BODY_BECAME_REQUIRED')).toBe(true);
    expect(breakingCodes.has('REQUEST_REQUIRED_PROPERTY_ADDED')).toBe(true);
    expect(breakingCodes.has('RESPONSE_TYPE_CHANGED')).toBe(true);

    const nonBreakingCodes = new Set(diff.nonBreaking.map((c) => c.code));
    expect(nonBreakingCodes.has('ENDPOINT_ADDED')).toBe(true);
    expect(nonBreakingCodes.has('REQUEST_OPTIONAL_PROPERTY_ADDED')).toBe(true);
    expect(nonBreakingCodes.has('RESPONSE_PROPERTY_ADDED')).toBe(true);
    expect(nonBreakingCodes.has('RESPONSE_STATUS_ADDED')).toBe(true);
  });

  it('enforces workspace boundary, file-count limit, and byte limit in diagnoseOpenApiSpec', () => {
    const { root, write } = createWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'openapi-diag-outside-'));
    tempDirs.push(outside);
    writeFileSync(join(outside, 'openapi.yml'), 'openapi: "3.1.0"\ninfo:\n  title: Outside\npaths: {}\n', 'utf8');

    // allowedRootDir escape rejection
    expect(() =>
      diagnoseOpenApiSpec({ rootDir: outside, allowedRootDir: root })
    ).toThrow(/PATH_TRAVERSAL_DENIED/);

    // Oversized entry file (> MAX_SPEC_BYTES) reported cleanly as SPEC_PARSE_ERROR
    write('huge.json', `{"openapi":"3.1.0","info":{"title":"${'x'.repeat(8 * 1024 * 1024 + 64)}"},"paths":{}}`);
    const hugeReport = diagnoseOpenApiSpec({ rootDir: root, specPath: 'huge.json' });
    expect(hugeReport.valid).toBe(false);
    expect(hugeReport.issues[0]?.code).toBe('SPEC_PARSE_ERROR');
    expect(hugeReport.issues[0]?.message).toContain('SPEC_LIMIT');

    // Exceeding MAX_SPEC_FILES (128) across external $refs stops cleanly with REF_PARSE_ERROR
    const pathsObj: Record<string, unknown> = {};
    for (let i = 0; i < 130; i++) {
      write(`refs/s${i}.json`, JSON.stringify({ type: 'string' }));
      pathsObj[`/r${i}`] = {
        get: {
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: `./refs/s${i}.json` } } } },
            '400': { description: 'Err', content: { 'application/json': { schema: { type: 'object' } } } },
          },
        },
      };
    }
    write('many.json', JSON.stringify({ openapi: '3.1.0', info: { title: 'Many', version: '1' }, paths: pathsObj }));
    const manyReport = diagnoseOpenApiSpec({ rootDir: root, specPath: 'many.json' });
    expect(manyReport.valid).toBe(false);
    expect(manyReport.issues.some((i) => i.code === 'REF_PARSE_ERROR' && i.message.includes('SPEC_LIMIT'))).toBe(true);
  });

  it('resolves external $ref parameters/responses in diagnostics and checks 401/403 auth coverage without public false positives', () => {
    const { root, write } = createWorkspace();
    write(
      'params.yml',
      `OrderId:
  name: orderId
  in: path
  required: true
  schema:
    type: string
`
    );
    write(
      'responses.yml',
      `ValidationError:
  description: Validation error
  content:
    application/json:
      schema:
        type: object
        properties:
          message:
            type: string
`
    );
    write(
      'openapi.yml',
      `openapi: "3.1.0"
info:
  title: Multi-file Diagnostics
  version: "1.0.0"
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
security:
  - bearerAuth: []
paths:
  /orders/{orderId}:
    parameters:
      - $ref: "./params.yml#/OrderId"
    get:
      responses:
        "200":
          description: OK
        "422":
          $ref: "./responses.yml#/ValidationError"
  /public-health:
    get:
      security: []
      responses:
        "200":
          description: OK
        "500":
          description: Fail
          content:
            application/json:
              schema:
                type: object
  /admin/audit:
    get:
      responses:
        "200":
          description: OK
        "401":
          description: Unauthorized
          content:
            application/json:
              schema:
                type: object
`
    );

    const report = diagnoseOpenApiSpec({ rootDir: root });
    expect(report.valid).toBe(true);
    const codes = report.issues.map((i) => i.code);
    expect(codes).not.toContain('UNDECLARED_PATH_PARAMETER');
    expect(codes).not.toContain('ERROR_RESPONSE_MISSING_SCHEMA');
    const authIssues = report.issues.filter((i) => i.code === 'AUTH_ENDPOINT_MISSING_401_403');
    expect(authIssues).toHaveLength(1);
    expect(authIssues[0]?.severity).toBe('info');
    expect(authIssues[0]?.pointer).toBe('/paths/~1orders~1{orderId}/get');
  });

  it('never starves breaking changes when non-breaking changes exceed 250 in diffOpenApiSpecs', () => {
    const basePaths: Record<string, unknown> = {};
    const targetPaths: Record<string, unknown> = {};
    for (let i = 0; i < 270; i++) {
      basePaths[`/items/${i}`] = {
        get: {
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
            },
          },
        },
      };
      targetPaths[`/items/${i}`] = {
        get: {
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { id: { type: 'string' }, extra: { type: 'string' } } },
                },
              },
            },
          },
        },
      };
    }
    basePaths['/zz-removed'] = { get: { responses: { '200': { description: 'OK' } } } };

    const report = diffOpenApiSpecs(
      { openapi: '3.1.0', info: { title: 'A', version: '1' }, paths: basePaths },
      { openapi: '3.1.0', info: { title: 'A', version: '2' }, paths: targetPaths }
    );
    expect(report.hasBreakingChanges).toBe(true);
    expect(report.summary.breakingCount).toBe(1);
    expect(report.summary.nonBreakingCount).toBe(270);
    expect(report.summary.truncated).toBe(true);
    expect(report.breaking).toHaveLength(1);
    expect(report.breaking[0]?.code).toBe('ENDPOINT_REMOVED');
    expect(report.breaking[0]?.endpoint).toBe('GET /zz-removed');
  });

  it('resolves bounded configurable enterprise spec limits from environment overrides', () => {
    const defaults = resolveSpecLimits({});
    expect(defaults.maxSpecBytes).toBe(8 * 1024 * 1024);
    expect(defaults.maxSpecFiles).toBe(128);
    expect(defaults.maxNodeVisits).toBe(250_000);
    expect(defaults.maxCachedSpecs).toBe(8);

    const overridden = resolveSpecLimits({
      OPENAPI_MCP_MAX_SPEC_BYTES: String(32 * 1024 * 1024),
      OPENAPI_MCP_MAX_SPEC_FILES: '512',
      OPENAPI_MCP_MAX_NODE_VISITS: '1000000',
      OPENAPI_MCP_MAX_CACHED_SPECS: '16',
    });
    expect(overridden.maxSpecBytes).toBe(32 * 1024 * 1024);
    expect(overridden.maxSpecFiles).toBe(512);
    expect(overridden.maxNodeVisits).toBe(1_000_000);
    expect(overridden.maxCachedSpecs).toBe(16);

    // Clamps above maximums and ignores invalid/below-min values
    const clamped = resolveSpecLimits({
      OPENAPI_MCP_MAX_SPEC_BYTES: String(999 * 1024 * 1024),
      OPENAPI_MCP_MAX_SPEC_FILES: '99999',
      OPENAPI_MCP_MAX_NODE_VISITS: 'invalid',
      OPENAPI_MCP_MAX_CACHED_SPECS: '0',
    });
    expect(clamped.maxSpecBytes).toBe(64 * 1024 * 1024);
    expect(clamped.maxSpecFiles).toBe(1024);
    expect(clamped.maxNodeVisits).toBe(250_000);
    expect(clamped.maxCachedSpecs).toBe(8);
  });

  it('lazily expands targeted endpoint/schema subtrees without expanding unrelated paths or external refs', () => {
    clearLazySpecCache();
    const { root, write } = createWorkspace();
    write(
      'schemas/external.yml',
      `User:
  type: object
  properties:
    id: { type: string }
    self:
      $ref: "#/User"
`
    );

    const manyPaths: Record<string, unknown> = {
      '/users': {
        get: {
          operationId: 'listUsers',
          summary: 'List users',
          tags: ['Users'],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: './schemas/external.yml#/User' },
                },
              },
            },
            '400': {
              description: 'Bad Request',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    };
    for (let i = 0; i < 60; i++) {
      manyPaths[`/heavy/${i}`] = {
        post: {
          operationId: `heavyOp${i}`,
          summary: `Heavy op ${i}`,
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: `#/components/schemas/HeavyModel` },
                },
              },
            },
          },
        },
      };
    }

    write(
      'openapi.yml',
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Lazy API', version: '1.0.0' },
        paths: manyPaths,
        components: {
          schemas: {
            HeavyModel: {
              type: 'object',
              properties: Object.fromEntries(
                Array.from({ length: 40 }, (_, k) => [`field_${k}`, { type: 'string', description: 'Heavy field' }])
              ),
            },
          },
        },
      })
    );

    const raw = loadRawOpenApiDocument({ rootDir: root });
    expect(raw.fromCache).toBe(false);
    // Entry file loaded lazily without reading external ref yet
    expect(raw.locations.size).toBe(0);

    const summary = buildRawEndpointSummary(raw);
    expect(summary.totalEndpoints).toBe(61);
    expect(summary.endpoints[0]?.errorStatusCodes).toEqual(['400']);

    const expanded = expandPointerSubtree(raw, '/paths/~1users/get');
    expect(expanded.fromCache).toBe(false);
    expect(expanded.nodeVisits).toBeLessThan(80);
    const val = expanded.value as any;
    expect(val.operationId).toBe('listUsers');
    expect(val.responses['200'].content['application/json'].schema.properties.self).toBe('[Circular: #/User]');

    // Second call hits LRU subtree cache
    const cachedSubtree = expandPointerSubtree(raw, '/paths/~1users/get');
    expect(cachedSubtree.fromCache).toBe(true);
    expect(loadRawOpenApiDocument({ rootDir: root }).fromCache).toBe(true);
  });

  it('detects breaking validation constraint tightenings and oneOf/anyOf union branch changes in diffOpenApiSpecs', () => {
    const base = {
      openapi: '3.1.0',
      info: { title: 'Constraint API', version: '1.0.0' },
      paths: {
        '/search': {
          get: {
            parameters: [
              { name: 'q', in: 'query', schema: { type: 'string' } },
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
              { name: 'tag', in: 'query', schema: { type: 'string', minLength: 2, maxLength: 20 } },
            ],
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        code: { type: 'string', minLength: 4, pattern: '^[A-Z]+$' },
                        result: {
                          oneOf: [{ type: 'string' }, { type: 'integer' }],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      payload: {
                        oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'boolean' }],
                      },
                      items: { type: 'array', items: { type: 'string' }, minItems: 1 },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    const target = {
      openapi: '3.1.0',
      info: { title: 'Constraint API', version: '2.0.0' },
      paths: {
        '/search': {
          get: {
            parameters: [
              { name: 'q', in: 'query', schema: { type: 'string', minLength: 3 } },
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 5, maximum: 50 } },
              { name: 'tag', in: 'query', schema: { type: 'string', minLength: 1, maxLength: 30 } },
            ],
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        code: { type: 'string', minLength: 2 },
                        result: {
                          oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'boolean' }],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      payload: {
                        oneOf: [{ type: 'string' }, { type: 'integer' }],
                      },
                      items: { type: 'array', items: { type: 'string' }, minItems: 2, uniqueItems: true },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    const report = diffOpenApiSpecs(base, target);
    expect(report.hasBreakingChanges).toBe(true);

    const breakingLocCodes = report.breaking.map((c) => `${c.code}@${c.location}`);
    expect(breakingLocCodes).toContain('REQUEST_CONSTRAINT_TIGHTENED@parameters.query:q');
    expect(breakingLocCodes).toContain('REQUEST_CONSTRAINT_TIGHTENED@parameters.query:limit');
    expect(breakingLocCodes).toContain('RESPONSE_CONSTRAINT_RELAXED@responses.200.application/json.code');
    expect(breakingLocCodes).toContain('RESPONSE_UNION_BRANCH_ADDED@responses.200.application/json.result');
    expect(breakingLocCodes).toContain('REQUEST_UNION_BRANCH_REMOVED@requestBody.application/json.payload');
    expect(breakingLocCodes).toContain('REQUEST_CONSTRAINT_TIGHTENED@requestBody.application/json.items');

    const nonBreakingLocCodes = report.nonBreaking.map((c) => `${c.code}@${c.location}`);
    expect(nonBreakingLocCodes).toContain('REQUEST_CONSTRAINT_RELAXED@parameters.query:tag');
  });
});
