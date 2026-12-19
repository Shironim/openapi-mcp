import { describe, expect, it, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffOpenApiSpecs } from '../src/engine/spec-diff.js';

const cli = join(import.meta.dir, '../src/index.ts');
const unrestricted = { type: 'string' };
const restricted = { ...unrestricted, enum: ['active'] };
const body = (schema: object) => ({ name: 'payload', in: 'body', schema });
const query = (schema: object) => ({ name: 'status', in: 'query', schema });
const response = (schema: object) => ({
  description: 'OK',
  content: { 'application/json': { schema: { type: 'object', properties: { status: schema } } } },
});
const spec = (parameter: object, ok: object, swagger = false, method = 'get') => ({
  ...(swagger ? { swagger: '2.0' } : { openapi: '3.0.3' }),
  info: { title: 'Example', version: '1' },
  paths: { '/items': { [method]: { parameters: [parameter], responses: { '200': ok } } } },
});

describe('OpenAPI Spec Diff Contract', () => {
  test.each([
    [spec(query(unrestricted), response(unrestricted)), spec(query(restricted), response(unrestricted)), 'REQUEST_ENUM_ADDED'],
    [spec(query(unrestricted), response(restricted)), spec(query(unrestricted), response(unrestricted)), 'RESPONSE_ENUM_REMOVED'],
    [spec({ name: 'status', in: 'query', type: 'string' }, { description: 'OK' }, true),
      spec({ name: 'status', in: 'query', type: 'integer' }, { description: 'OK' }, true), 'REQUEST_TYPE_CHANGED'],
    [spec(query(unrestricted), response(unrestricted)), spec(query({ type: 'integer' }), response(unrestricted)), 'REQUEST_TYPE_CHANGED'],
    [spec(body(unrestricted), { description: 'OK' }, true, 'post'),
      spec(body({ type: 'integer' }), { description: 'OK' }, true, 'post'), 'REQUEST_TYPE_CHANGED'],
  ])('classifies contract change %# (%s)', (base, target, code) => {
    const changed = diffOpenApiSpecs(base, target);
    expect(changed.hasBreakingChanges).toBe(true);
    expect(changed.breaking.map((f) => f.code)).toEqual([code]);

    const same = diffOpenApiSpecs(base, base);
    expect(same.hasBreakingChanges).toBe(false);
    expect(same.summary.totalChanges).toBe(0);

    if (code !== 'REQUEST_TYPE_CHANGED') {
      expect(diffOpenApiSpecs(target, base).hasBreakingChanges).toBe(false);
    }
  });

  it('records RESPONSE_MEDIA_TYPE_ADDED as non-breaking when a new response media type is added', () => {
    const base = spec(query(unrestricted), response(unrestricted));
    const target = spec(query(unrestricted), {
      description: 'OK',
      content: {
        'application/json': { schema: { type: 'object', properties: { status: unrestricted } } },
        'text/csv': { schema: { type: 'string' } },
      },
    });
    const diff = diffOpenApiSpecs(base, target);
    expect(diff.hasBreakingChanges).toBe(false);
    expect(diff.nonBreaking.some((f) => f.code === 'RESPONSE_MEDIA_TYPE_ADDED')).toBe(true);
  });

  it('detects breaking response schema changes in Swagger 2.0 specs', () => {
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

  it('exposes --json --fail-on-breaking exit codes through the CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openapi-diff-cli-'));
    try {
      const basePath = join(dir, 'base.json');
      const targetPath = join(dir, 'target.json');
      await Promise.all([
        writeFile(basePath, JSON.stringify(spec(query(unrestricted), response(unrestricted)))),
        writeFile(targetPath, JSON.stringify(spec(query(restricted), response(unrestricted)))),
      ]);

      const breaking = Bun.spawnSync([process.execPath, cli, 'diff', basePath, targetPath, '--json', '--fail-on-breaking'], { cwd: dir });
      expect(breaking.stderr.toString()).toBe('');
      expect(breaking.exitCode).toBe(1);
      expect(JSON.parse(breaking.stdout.toString()).breaking.map((f: { code: string }) => f.code)).toEqual(['REQUEST_ENUM_ADDED']);

      const clean = Bun.spawnSync([process.execPath, cli, 'diff', basePath, basePath, '--json', '--fail-on-breaking'], { cwd: dir });
      expect(clean.exitCode).toBe(0);
      expect(JSON.parse(clean.stdout.toString()).summary.totalChanges).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('detects added request media types and response statuses that match Object.prototype keys', () => {
    const base = {
      openapi: '3.1.0',
      info: { title: 'Demo', version: '1.0.0' },
      paths: {
        '/items': {
          post: {
            requestBody: {
              content: {
                'application/json': { schema: { type: 'object' } },
              },
            },
            responses: {
              '200': { description: 'OK' },
            },
          },
        },
      },
    };
    const target = {
      openapi: '3.1.0',
      info: { title: 'Demo', version: '1.0.0' },
      paths: {
        '/items': {
          post: {
            requestBody: {
              content: {
                'application/json': { schema: { type: 'object' } },
                toString: { schema: { type: 'string' } },
              },
            },
            responses: {
              '200': { description: 'OK' },
              constructor: { description: 'Custom' },
            },
          },
        },
      },
    };

    const report = diffOpenApiSpecs(base, target);
    const nonBreakingCodes = report.nonBreaking.map((c) => c.code);
    expect(nonBreakingCodes).toContain('REQUEST_MEDIA_TYPE_ADDED');
    expect(nonBreakingCodes).toContain('RESPONSE_STATUS_ADDED');
  });
});
