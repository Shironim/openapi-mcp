import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createOpenApiMcpServer } from '../src/mcp/server.js';
import { OpenApiTelemetry } from '../src/telemetry/telemetry.js';

describe('OpenApiTelemetry', () => {
  let tempDir: string;
  let logPath: string;
  let origEnvLogPath: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'openapi-telemetry-'));
    logPath = join(tempDir, 'openapi.log');
    origEnvLogPath = process.env.OPENAPI_MCP_LOG_PATH;
    process.env.OPENAPI_MCP_LOG_PATH = logPath;
  });

  afterEach(() => {
    if (origEnvLogPath === undefined) delete process.env.OPENAPI_MCP_LOG_PATH;
    else process.env.OPENAPI_MCP_LOG_PATH = origEnvLogPath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('records MCP tool calls with source_bytes and context savings percentage', async () => {
    const ws = join(tempDir, 'api-project');
    mkdirSync(ws, { recursive: true });
    const specContent = `openapi: 3.1.0\ninfo:\n  title: Test API\n  version: 1.0.0\npaths:\n  /orders:\n    get:\n      responses:\n        '200':\n          description: ${'A'.repeat(600)}\n`;
    writeFileSync(join(ws, 'openapi.yml'), specContent);

    const server = createOpenApiMcpServer({ defaultRootDir: ws });
    const handler = (server as any)._requestHandlers.get('tools/call') ?? (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
    const res = await handler({
      method: 'tools/call',
      params: { name: 'openapi_query', arguments: { code: "Object.keys(spec.paths ?? {})" } },
    });
    expect(res.isError).toBeUndefined();
    expect(existsSync(logPath)).toBe(true);

    const [entry] = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(entry).toMatchObject({
      server: 'openapi-mcp',
      event: 'tool_call_completed',
      tool: 'openapi_query',
      status: 'success',
      spec_path: 'openapi.yml',
    });
    expect(entry.metrics.source_bytes).toBe(Buffer.byteLength(specContent));

    const summary = OpenApiTelemetry.getSummary({ workspaceRoot: ws });
    expect(summary.totalCalls).toBe(1);
    expect(summary.totalSourceBytes).toBe(Buffer.byteLength(specContent));
    expect(summary.contextSavingsPercent).toBeGreaterThan(50);

    await server.close();
  });

  it('exposes openapi-mcp stats --json via CLI', () => {
    OpenApiTelemetry.recordToolResponse(
      { tool: 'openapi_inspect', action: 'endpoints', durationMs: 9, workspaceRoot: tempDir, sourceBytes: 2000 },
      { content: [{ type: 'text', text: '{"endpoints":[]}' }] }
    );
    const entry = resolve(import.meta.dir, '../src/index.ts');
    const res = spawnSync(process.execPath, [entry, 'stats', '--json', '--root', tempDir], {
      encoding: 'utf8',
      env: { ...process.env, OPENAPI_MCP_LOG_PATH: logPath },
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.totalCalls).toBe(1);
    expect(parsed.toolBreakdown.openapi_inspect.calls).toBe(1);
  });

  it('aggregates prototype-key tool names like constructor and toString without throwing', () => {
    OpenApiTelemetry.recordToolResponse(
      { tool: 'constructor', durationMs: 5, workspaceRoot: tempDir },
      { content: [{ type: 'text', text: '{}' }] }
    );
    OpenApiTelemetry.recordToolResponse(
      { tool: 'toString', durationMs: 7, workspaceRoot: tempDir },
      { content: [{ type: 'text', text: '{}' }] }
    );

    const summary = OpenApiTelemetry.getSummary({ workspaceRoot: tempDir });
    expect(summary.totalCalls).toBe(2);
    expect(summary.toolBreakdown['constructor']?.calls).toBe(1);
    expect(summary.toolBreakdown['toString']?.calls).toBe(1);
  });
});
