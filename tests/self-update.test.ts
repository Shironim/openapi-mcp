import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectInstallChannel,
  parseChecksumForAsset,
  resolveReleaseAssetName,
  runOpenApiMcpUpdate,
} from '../src/cli/update.js';

describe('openapi-mcp self-update', () => {
  it('detects standalone, bun-global, and npm-global channels', () => {
    expect(detectInstallChannel('/home/user/.local/bin/openapi-mcp', '/$bunfs/root/openapi-mcp')).toBe('standalone');
    expect(detectInstallChannel('/usr/local/bin/bun', '/home/user/.bun/install/global/node_modules/@dimassetoid/openapi-mcp/dist/index.js')).toBe('bun-global');
    expect(detectInstallChannel('/usr/bin/node', '/usr/lib/node_modules/@dimassetoid/openapi-mcp/dist/index.js')).toBe('npm-global');
  });

  it('resolves release asset names and parses checksums', () => {
    expect(resolveReleaseAssetName('openapi-mcp', 'linux', 'x64')).toBe('openapi-mcp-linux-x64');
    const sum = 'e'.repeat(64);
    expect(parseChecksumForAsset(`${sum}  openapi-mcp-linux-x64\n`, 'openapi-mcp-linux-x64')).toBe(sum);
  });

  it('performs verified standalone binary replacement', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-mcp-update-test-'));
    const binPath = path.join(tmpDir, 'openapi-mcp');
    fs.writeFileSync(binPath, 'old-openapi-mcp');

    const newBytes = Buffer.from('new-openapi-mcp-v9.9.9');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/checksums.txt')) return new Response(`${hash}  openapi-mcp-linux-x64\n`, { status: 200 });
      if (u.endsWith('/openapi-mcp-linux-x64')) return new Response(newBytes, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const res = await runOpenApiMcpUpdate(
      { version: '9.9.9' },
      {
        execPath: binPath,
        entryPath: '/$bunfs/root/openapi-mcp',
        platform: 'linux',
        arch: 'x64',
        fetchFn: mockFetch,
      }
    );

    expect(res.updated).toBe(true);
    expect(fs.readFileSync(binPath, 'utf8')).toBe('new-openapi-mcp-v9.9.9');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
