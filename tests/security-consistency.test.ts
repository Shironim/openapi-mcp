import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseOpenApiSpec } from '../src/engine/spec-diagnostics.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openapi-sec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Security consistency diagnostics', () => {
  it('flags mutating operations missing security while allowing explicit security: [] and global security', () => {
    const dir = createTempDir();
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Sec API', version: '1.0.0' },
        components: {
          securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
        },
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: { '200': { description: 'OK' }, '400': { description: 'Bad', content: { 'application/json': { schema: { type: 'object' } } } } },
            },
            post: {
              operationId: 'createItem',
              responses: { '201': { description: 'Created' }, '400': { description: 'Bad', content: { 'application/json': { schema: { type: 'object' } } } } },
            },
          },
          '/items/{id}': {
            patch: {
              operationId: 'updateItem',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              responses: { '200': { description: 'OK' }, '400': { description: 'Bad', content: { 'application/json': { schema: { type: 'object' } } } } },
            },
            delete: {
              operationId: 'deleteItem',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              security: [{ bearerAuth: [] }],
              responses: { '204': { description: 'No Content' }, '401': { description: 'Unauthorized', content: { 'application/json': { schema: { type: 'object' } } } } },
            },
          },
          '/auth/login': {
            post: {
              operationId: 'login',
              security: [],
              responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized', content: { 'application/json': { schema: { type: 'object' } } } } },
            },
          },
        },
      }),
    );

    const report = diagnoseOpenApiSpec({ rootDir: dir });
    const secIssues = report.issues.filter((i) => i.code === 'MUTATING_ENDPOINT_MISSING_SECURITY');
    expect(secIssues.length).toBe(2);
    expect(secIssues.every((i) => i.severity === 'warning')).toBe(true);
    expect(secIssues.map((i) => i.pointer).sort()).toEqual([
      '/paths/~1items/post',
      '/paths/~1items~1{id}/patch',
    ]);
  });

  it('does not flag mutating endpoints when global security covers them', () => {
    const dir = createTempDir();
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Global Sec API', version: '1.0.0' },
        security: [{ bearerAuth: [] }],
        components: {
          securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
        },
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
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
    expect(report.issues.some((i) => i.code === 'MUTATING_ENDPOINT_MISSING_SECURITY')).toBe(false);
  });

  it('does not emit security warnings when the spec defines no securitySchemes', () => {
    const dir = createTempDir();
    writeFileSync(
      join(dir, 'openapi.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Open API', version: '1.0.0' },
        paths: {
          '/ping': {
            post: {
              operationId: 'ping',
              responses: {
                '200': { description: 'OK' },
                '400': { description: 'Bad', content: { 'application/json': { schema: { type: 'object' } } } },
              },
            },
          },
        },
      }),
    );

    const report = diagnoseOpenApiSpec({ rootDir: dir });
    expect(report.issues.some((i) => i.code === 'MUTATING_ENDPOINT_MISSING_SECURITY')).toBe(false);
  });
});
