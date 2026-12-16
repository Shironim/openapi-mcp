import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const DOCS_SITE = join(ROOT, 'docs/site');

function listMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listMarkdownFiles(full));
    } else if (entry.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function extractRegisteredToolNames(): string[] {
  const serverSrc = readFileSync(join(ROOT, 'src/mcp/server.ts'), 'utf8');
  const matches = [...serverSrc.matchAll(/const\s+[A-Z0-9_]+_NAME\s*=\s*['"]([a-z0-9_]+)['"]/g)];
  return [...new Set(matches.map((m) => m[1]!))].sort();
}

describe('docs/site parity', () => {
  it('validates YAML frontmatter (title & description) on all docs/site markdown files', () => {
    const files = listMarkdownFiles(DOCS_SITE);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      expect(fm, `${file} missing YAML frontmatter`).not.toBeNull();
      expect(fm?.[1]).toMatch(/^title:\s*.+/m);
      expect(fm?.[1]).toMatch(/^description:\s*.+/m);
    }
  });

  it('keeps docs/site/manifest.json in 1:1 parity with src/mcp/server.ts tools', () => {
    const manifestPath = join(DOCS_SITE, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      tools: Array<{ name: string; description: string; docPath: string }>;
    };

    const runtimeNames = extractRegisteredToolNames();
    expect(runtimeNames.length).toBeGreaterThan(0);
    const manifestNames = manifest.tools.map((t) => t.name).sort();
    expect(manifestNames).toEqual(runtimeNames);

    for (const tool of manifest.tools) {
      expect(tool.description.trim().length).toBeGreaterThan(0);
      const rel = tool.docPath.replace(/^\/docs\/?/, '');
      const mdPath = join(DOCS_SITE, `${rel}.md`);
      expect(existsSync(mdPath), `Missing doc page for ${tool.name}: ${mdPath}`).toBe(true);
    }
  });
});
