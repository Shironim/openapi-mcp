import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchemaIndex } from '../src/engine/schema-index.js';
import { diagnoseOpenApiSpec } from '../src/engine/spec-diagnostics.js';
import { loadOpenApiSpec } from '../src/engine/spec-loader.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Schema uniqueEndpoints and unused security scheme diagnostics', () => {
  it('deduplicates section-level usedBy entries into uniqueEndpoints', () => {
    const dir = createTempDir('openapi-unique-ep-');
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Users API', version: '1.0.0' },
        components: {
          schemas: {
            User: { type: 'object', properties: { id: { type: 'string' } } },
          },
        },
        paths: {
          '/users': {
            post: {
              operationId: 'createUser',
              requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
              responses: {
                '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
                '201': { description: 'Created', content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
              },
            },
          },
        },
      }),
    );

    const loaded = loadOpenApiSpec({ rootDir: dir });
    const index = buildSchemaIndex(
      loaded.spec as Record<string, unknown>,
      loaded.specPath,
      loaded.sourceLocations,
      loaded.schemaUsages,
    );
    const user = index.schemas.find((s) => s.name === 'User')!;
    expect(user.usedBy.length).toBe(3);
    expect(user.uniqueEndpoints).toEqual(['POST /users']);
  });

  it('flags declared securitySchemes that are never referenced', () => {
    const dir = createTempDir('openapi-unused-sec-');
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Auth API', version: '1.0.0' },
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer' },
            legacyApiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
          },
        },
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              security: [{ bearerAuth: [] }],
              responses: {
                '201': { description: 'Created' },
                '401': { description: 'Unauthorized', content: { 'application/json': { schema: { type: 'object' } } } },
              },
            },
          },
        },
      }),
    );

    const report = diagnoseOpenApiSpec({ rootDir: dir });
    const unused = report.issues.filter((i) => i.code === 'UNUSED_SECURITY_SCHEME');
    expect(unused.length).toBe(1);
    expect(unused[0]!.severity).toBe('warning');
    expect(unused[0]!.pointer).toBe('/components/securitySchemes/legacyApiKey');
  });
});
