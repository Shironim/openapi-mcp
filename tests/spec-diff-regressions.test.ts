import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test.each([
  [spec(query(unrestricted), response(unrestricted)), spec(query(restricted), response(unrestricted)), 'REQUEST_ENUM_ADDED'],
  [spec(query(unrestricted), response(restricted)), spec(query(unrestricted), response(unrestricted)), 'RESPONSE_ENUM_REMOVED'],
  [spec({ name: 'status', in: 'query', type: 'string' }, { description: 'OK' }, true),
    spec({ name: 'status', in: 'query', type: 'integer' }, { description: 'OK' }, true), 'REQUEST_TYPE_CHANGED'],
  [spec(query(unrestricted), response(unrestricted)), spec(query({ type: 'integer' }), response(unrestricted)), 'REQUEST_TYPE_CHANGED'],
  [spec(body(unrestricted), { description: 'OK' }, true, 'post'),
    spec(body({ type: 'integer' }), { description: 'OK' }, true, 'post'), 'REQUEST_TYPE_CHANGED'],
])('detects contract change %# through the CLI', async (base, target, code) => {
  const dir = await mkdtemp(join(tmpdir(), 'openapi-diff-'));
  try {
    const paths = [join(dir, 'base.json'), join(dir, 'target.json')];
    await Promise.all([writeFile(paths[0]!, JSON.stringify(base)), writeFile(paths[1]!, JSON.stringify(target))]);
    const diff = (from: string, to: string) => {
      const run = Bun.spawnSync([process.execPath, cli, 'diff', from, to, '--json', '--fail-on-breaking'], { cwd: dir });
      expect(run.stderr.toString()).toBe('');
      return { exit: run.exitCode, report: JSON.parse(run.stdout.toString()) };
    };
    const changed = diff(paths[0]!, paths[1]!);
    expect(changed.exit).toBe(1);
    expect(changed.report.breaking.map((finding: { code: string }) => finding.code)).toEqual([code]);
    const same = diff(paths[0]!, paths[0]!);
    expect(same.exit).toBe(0);
    expect(same.report.summary.totalChanges).toBe(0);
    if (code !== 'REQUEST_TYPE_CHANGED') {
      expect(diff(paths[1]!, paths[0]!).exit).toBe(0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
