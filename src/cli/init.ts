import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OpenApiHarness = 'antigravity' | 'claude' | 'codex' | 'opencode';

export interface InitCliOptions {
  rootDir?: string;
  harnesses?: OpenApiHarness[];
}

export interface InitResult {
  createdOrUpdated: string[];
  skipped: string[];
  errors: string[];
  harnesses: OpenApiHarness[];
}

const HARNESS_SKILL_DIRS: Record<OpenApiHarness, string> = {
  antigravity: '.agents/skills/use-openapi-mcp',
  claude: '.claude/skills/use-openapi-mcp',
  codex: '.codex/skills/use-openapi-mcp',
  opencode: '.opencode/skills/use-openapi-mcp',
};

export function parseOpenApiHarnesses(raw?: string): OpenApiHarness[] {
  if (!raw || !raw.trim()) return ['antigravity'];
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return ['antigravity'];

  const resolved = new Set<OpenApiHarness>();
  for (const token of tokens) {
    if (token === 'all') {
      resolved.add('antigravity');
      resolved.add('claude');
      resolved.add('codex');
      resolved.add('opencode');
    } else if (token === 'antigravity') {
      resolved.add('antigravity');
    } else if (token === 'claude' || token === 'claude-code') {
      resolved.add('claude');
    } else if (token === 'codex') {
      resolved.add('codex');
    } else if (token === 'opencode') {
      resolved.add('opencode');
    } else {
      throw new Error(
        `Unsupported harness '${token}'. Supported: antigravity, claude, claude-code, codex, opencode, all.`
      );
    }
  }
  return [...resolved];
}

function loadSkillContent(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../skills/use-openapi-mcp/SKILL.md'),
    resolve(here, '../skills/use-openapi-mcp/SKILL.md'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
  }
  throw new Error('Could not locate skills/use-openapi-mcp/SKILL.md in openapi-mcp package.');
}

function writeIfChanged(targetPath: string, content: string): 'written' | 'skipped' {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (existsSync(targetPath) && readFileSync(targetPath, 'utf8') === content) {
    return 'skipped';
  }
  writeFileSync(targetPath, content, 'utf8');
  return 'written';
}

function writeMcpConfig(rootDir: string, harness: OpenApiHarness): { file: string; status: 'written' | 'skipped' } | null {
  if (harness === 'antigravity') return null;

  if (harness === 'codex') {
    const targetRel = '.codex/config.toml';
    const targetPath = join(rootDir, targetRel);
    mkdirSync(dirname(targetPath), { recursive: true });
    const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
    const activeHeader = /^[ \t]*\[[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*\.[ \t]*(?:openapi-mcp|"openapi-mcp"|'openapi-mcp')[ \t]*\][ \t]*(?:#.*)?$/m;
    const replacementLines = ['[mcp_servers.openapi-mcp]', 'command = "openapi-mcp"', 'args = ["serve"]'];
    if (activeHeader.test(existing)) {
      const lines = existing.split('\n');
      const startIdx = lines.findIndex((l) => activeHeader.test(l));
      let endIdx = lines.length;
      for (let i = startIdx + 1; i < lines.length; i++) {
        if (/^\[[^\]]+\]\s*(?:#.*)?$/.test((lines[i] ?? '').trim())) {
          endIdx = i;
          break;
        }
      }
      lines.splice(startIdx, endIdx - startIdx, ...replacementLines);
      const next = `${lines.join('\n').trimEnd()}\n`;
      if (next === existing) return { file: targetRel, status: 'skipped' };
      writeFileSync(targetPath, next, 'utf8');
      return { file: targetRel, status: 'written' };
    }
    const next = (existing.trim() ? `${existing.trim()}\n` : '') + `\n${replacementLines.join('\n')}\n`;
    writeFileSync(targetPath, next, 'utf8');
    return { file: targetRel, status: 'written' };
  }

  const targetRel = harness === 'opencode' ? 'opencode.json' : '.mcp.json';
  const targetPath = join(rootDir, targetRel);
  let data: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object in ${targetRel}`);
    }
    data = parsed as Record<string, unknown>;
  }

  if (harness === 'opencode') {
    const base = Object.keys(data).length > 0 ? data : { $schema: 'https://opencode.ai/config.json' };
    const mcp = base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp)
      ? (base.mcp as Record<string, unknown>)
      : {};
    mcp['openapi-mcp'] = { type: 'local', command: ['openapi-mcp', 'serve'], enabled: true };
    base.mcp = mcp;
    const status = writeIfChanged(targetPath, `${JSON.stringify(base, null, 2)}\n`);
    return { file: targetRel, status };
  }

  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
    ? (data.mcpServers as Record<string, unknown>)
    : {};
  servers['openapi-mcp'] = { command: 'openapi-mcp', args: ['serve'] };
  data.mcpServers = servers;
  const status = writeIfChanged(targetPath, `${JSON.stringify(data, null, 2)}\n`);
  return { file: targetRel, status };
}

export function runOpenApiInitCommand(options: InitCliOptions = {}): InitResult {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const harnesses: OpenApiHarness[] = options.harnesses && options.harnesses.length > 0 ? options.harnesses : ['antigravity'];
  const skillContent = loadSkillContent();

  const createdOrUpdated: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const harness of harnesses) {
    const skillPath = join(rootDir, HARNESS_SKILL_DIRS[harness], 'SKILL.md');
    try {
      const status = writeIfChanged(skillPath, skillContent);
      const rel = relative(rootDir, skillPath);
      if (status === 'written') createdOrUpdated.push(rel);
      else skipped.push(rel);
    } catch (err) {
      errors.push(`Failed to write ${skillPath}: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const mcpResult = writeMcpConfig(rootDir, harness);
      if (mcpResult) {
        if (mcpResult.status === 'written') createdOrUpdated.push(mcpResult.file);
        else skipped.push(mcpResult.file);
      }
    } catch (err) {
      errors.push(`Failed to configure MCP for ${harness}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { createdOrUpdated, skipped, errors, harnesses };
}
