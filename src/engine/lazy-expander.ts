import { statSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { buildEndpointIndex, type EndpointIndex } from './index-builder.js';
import { isRecord } from './json.js';
import { parseDocumentWithLocations, type SourceLocation } from './source-map.js';
import {
  MissingReferenceError,
  assertWorkspaceRoot,
  createSpecNodeExpander,
  deepFreeze,
  discoverSpec,
  inferPointerPosition,
  isSpecFileMissingError,
  readBoundedFileSnapshot,
  resolveJsonPointerSafe,
  resolveLocalSpecFile,
  resolvePointer,
  resolveSpecLimits,
  type FileFingerprint,
  type FileSnapshot,
  type LoadOpenApiSpecOptions,
  type SpecLimits,
} from './spec-loader.js';

export interface RawOpenApiDocument {
  entryPath: string;
  rootDir: string;
  entryDoc: Record<string, unknown>;
  schema31: boolean;
  entryFingerprint: FileFingerprint;
  sourceLocations: Readonly<Record<string, SourceLocation>>;
  parseFile: (canonicalPath: string) => unknown;
  locations: Map<string, string>;
  fromCache: boolean;
}

export interface LazySubtreeExpandResult {
  pointer: string;
  value: unknown;
  nodeVisits: number;
  expandedBytes: number;
  fromCache: boolean;
}

interface CachedRawDoc {
  rootDir: string;
  entryPath: string;
  schema31: boolean;
  entryFingerprint: FileFingerprint;
  parsedFiles: Map<string, unknown>;
  fileSourceLocations: Map<string, Map<string, SourceLocation>>;
  snapshots: Map<string, FileSnapshot>;
  locations: Map<string, string>;
  endpointSummary?: EndpointIndex;
}

const MAX_RAW_DOCS = 8;
const MAX_SUBTREE_CACHE_ENTRIES = 64;

const rawDocCache = new Map<string, CachedRawDoc>();
const subtreeCache = new Map<string, { value: unknown; nodeVisits: number; expandedBytes: number }>();

export function clearLazySpecCache(): void {
  rawDocCache.clear();
  subtreeCache.clear();
}

/**
 * Loads only the entry OpenAPI file without eagerly expanding nested or sibling $refs.
 * External $ref files are parsed lazily on demand only when touched by a targeted subtree.
 */
export function loadRawOpenApiDocument(options: LoadOpenApiSpecOptions = {}): RawOpenApiDocument {
  const limits = resolveSpecLimits();
  const rootInput = options.rootDir?.trim() || process.cwd();
  const root = assertWorkspaceRoot(rootInput, options.allowedRootDir);
  const entry = discoverSpec(root, rootInput, options.specPath);
  const cacheId = `${root}\0${entry}`;

  const existing = rawDocCache.get(cacheId);
  if (existing?.rootDir === root) {
    let fresh = false;
    try {
      const st = statSync(entry);
      const depMatch =
        st.mtimeMs === existing.entryFingerprint.mtimeMs &&
        st.ctimeMs === existing.entryFingerprint.ctimeMs &&
        st.size === existing.entryFingerprint.size;
      if (depMatch) {
        fresh = [...existing.locations].every(([alias, canonical]) =>
          resolveLocalSpecFile(alias, root, root)?.canonical === canonical
        );
      } else {
        const snap = readBoundedFileSnapshot(entry, limits.maxSpecBytes, limits.maxSpecBytes);
        fresh = snap.fingerprint.sha256 === existing.entryFingerprint.sha256;
      }
    } catch (error) {
      if (!isSpecFileMissingError(error) && !(error instanceof Error && error.message.startsWith('SPEC_CHANGED:'))) {
        throw error;
      }
      fresh = false;
    }

    rawDocCache.delete(cacheId);
    if (fresh) {
      rawDocCache.set(cacheId, existing);
      return toHandle(existing, root, limits, true);
    }
  }

  const state: CachedRawDoc = {
    rootDir: root,
    entryPath: entry,
    schema31: false,
    entryFingerprint: readBoundedFileSnapshot(entry, limits.maxSpecBytes, limits.maxSpecBytes).fingerprint,
    parsedFiles: new Map(),
    fileSourceLocations: new Map(),
    snapshots: new Map(),
    locations: new Map(),
  };

  let remainingBytes = limits.maxSpecBytes;
  const loadFile = (path: string): unknown => {
    if (state.parsedFiles.has(path)) return state.parsedFiles.get(path);
    if (state.snapshots.size >= limits.maxSpecFiles) {
      throw new Error(`SPEC_LIMIT: At most ${limits.maxSpecFiles} source files are supported.`);
    }
    const snap = readBoundedFileSnapshot(path, remainingBytes, limits.maxSpecBytes);
    remainingBytes -= snap.size;
    state.snapshots.set(path, snap);
    try {
      const relFile = relative(root, path).replace(/\\/g, '/');
      const parsed = parseDocumentWithLocations(snap.content, relFile);
      state.parsedFiles.set(path, parsed.value);
      state.fileSourceLocations.set(path, parsed.locations);
      return parsed.value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`SPEC_PARSE_ERROR: Failed to parse '${path}': ${message.slice(0, 400)}`);
    }
  };

  const entryDoc = loadFile(entry);
  if (!isRecord(entryDoc)) {
    throw new Error(`SPEC_PARSE_ERROR: Entry specification '${entry}' must be an object.`);
  }
  state.entryFingerprint = state.snapshots.get(entry)!.fingerprint;
  state.schema31 = typeof entryDoc.openapi === 'string' && /^3\.(?:[1-9]|\d{2,})\./.test(entryDoc.openapi);

  rawDocCache.set(cacheId, state);
  if (rawDocCache.size > MAX_RAW_DOCS) {
    rawDocCache.delete(rawDocCache.keys().next().value!);
  }

  return toHandle(state, root, limits, false);
}

function toHandle(
  state: CachedRawDoc,
  root: string,
  limits: SpecLimits,
  fromCache: boolean
): RawOpenApiDocument {
  let usedBytes = [...state.snapshots.values()].reduce((acc, s) => acc + s.size, 0);
  const parseFile = (canonicalPath: string): unknown => {
    if (state.parsedFiles.has(canonicalPath)) return state.parsedFiles.get(canonicalPath);
    if (state.snapshots.size >= limits.maxSpecFiles) {
      throw new Error(`SPEC_LIMIT: At most ${limits.maxSpecFiles} source files are supported.`);
    }
    const snap = readBoundedFileSnapshot(canonicalPath, limits.maxSpecBytes - usedBytes, limits.maxSpecBytes);
    usedBytes += snap.size;
    state.snapshots.set(canonicalPath, snap);
    try {
      const relFile = relative(root, canonicalPath).replace(/\\/g, '/');
      const parsed = parseDocumentWithLocations(snap.content, relFile);
      state.parsedFiles.set(canonicalPath, parsed.value);
      state.fileSourceLocations.set(canonicalPath, parsed.locations);
      return parsed.value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`SPEC_PARSE_ERROR: Failed to parse '${canonicalPath}': ${message.slice(0, 400)}`);
    }
  };

  const entryLocations = state.fileSourceLocations.get(state.entryPath);
  const sourceLocations: Record<string, SourceLocation> = entryLocations
    ? Object.fromEntries(entryLocations.entries())
    : {};

  return {
    entryPath: state.entryPath,
    rootDir: state.rootDir,
    entryDoc: state.parsedFiles.get(state.entryPath) as Record<string, unknown>,
    schema31: state.schema31,
    entryFingerprint: state.entryFingerprint,
    sourceLocations,
    parseFile,
    locations: state.locations,
    fromCache,
  };
}

function resolveShallowRefNode(
  node: unknown,
  rawDoc: RawOpenApiDocument,
  currentFile = rawDoc.entryPath,
  maxHops = 8
): unknown {
  let cursor = node;
  let file = currentFile;
  for (let hop = 0; hop < maxHops; hop++) {
    if (!isRecord(cursor) || typeof cursor.$ref !== 'string') return cursor;
    const ref = cursor.$ref.trim();
    const hash = ref.indexOf('#');
    const path = hash < 0 ? ref : ref.slice(0, hash);
    const fragment = hash < 0 ? '' : ref.slice(hash + 1);
    let targetFile = file;
    if (path) {
      const location = resolveLocalSpecFile(path, rawDoc.rootDir, dirname(file));
      if (!location) throw new MissingReferenceError(path, file);
      rawDoc.locations.set(location.candidate, location.canonical);
      targetFile = location.canonical;
    }
    cursor = resolvePointer(rawDoc.parseFile(targetFile), fragment, ref);
    file = targetFile;
  }
  return cursor;
}

/**
 * Builds the endpoint summary index from a raw OpenAPI document in O(endpoints) without
 * expanding deep nested schemas on unrelated endpoints.
 */
export function buildRawEndpointSummary(rawDoc: RawOpenApiDocument): EndpointIndex {
  const entry = rawDoc.entryDoc;
  const rawPaths = isRecord(entry.paths) ? entry.paths : {};
  const shallowPaths: Record<string, unknown> = {};

  for (const [pathKey, rawPathItem] of Object.entries(rawPaths)) {
    const resolvedPathItem = resolveShallowRefNode(rawPathItem, rawDoc);
    if (!isRecord(resolvedPathItem)) {
      shallowPaths[pathKey] = resolvedPathItem;
      continue;
    }

    const shallowItem: Record<string, unknown> = { ...resolvedPathItem };
    for (const [key, value] of Object.entries(resolvedPathItem)) {
      if (!isRecord(value)) continue;
      if (typeof value.$ref === 'string') {
        const resolvedOp = resolveShallowRefNode(value, rawDoc);
        shallowItem[key] = resolvedOp;
      }
      const opObj = shallowItem[key];
      if (isRecord(opObj) && isRecord(opObj.responses)) {
        const nextResponses: Record<string, unknown> = { ...opObj.responses };
        for (const [code, resp] of Object.entries(opObj.responses)) {
          if (isRecord(resp) && typeof resp.$ref === 'string') {
            nextResponses[code] = resolveShallowRefNode(resp, rawDoc);
          }
        }
        shallowItem[key] = { ...opObj, responses: nextResponses };
      }
    }
    shallowPaths[pathKey] = shallowItem;
  }

  return buildEndpointIndex(
    { ...entry, paths: shallowPaths },
    rawDoc.entryPath,
    rawDoc.sourceLocations
  );
}

/**
 * Lazily resolves and expands only the $refs reachable from the given JSON Pointer
 * (e.g. `/paths/~1users/get` or `/components/schemas/Order`).
 */
export function expandPointerSubtree(
  rawDoc: RawOpenApiDocument,
  pointer: string,
  limits: SpecLimits = resolveSpecLimits()
): LazySubtreeExpandResult {
  const normalizedPointer = pointer === '/' ? '' : pointer.startsWith('#') ? pointer.slice(1) : pointer;
  const cacheKey = `${rawDoc.entryPath}\0${rawDoc.entryFingerprint.sha256}\0${normalizedPointer}`;
  const cached = subtreeCache.get(cacheKey);
  if (cached) {
    subtreeCache.delete(cacheKey);
    subtreeCache.set(cacheKey, cached);
    return { pointer: normalizedPointer, ...cached, fromCache: true };
  }

  const resolvedTarget = resolveJsonPointerSafe(rawDoc.entryDoc, normalizedPointer);
  if (!resolvedTarget.ok) {
    throw new Error(`INVALID_POINTER: '${pointer}': ${resolvedTarget.reason}`);
  }

  const expander = createSpecNodeExpander({
    root: rawDoc.rootDir,
    entry: rawDoc.entryPath,
    schema31: rawDoc.schema31,
    limits,
    parseFile: rawDoc.parseFile,
    locations: rawDoc.locations,
  });

  const value = deepFreeze(
    expander.expand(
      resolvedTarget.value,
      rawDoc.entryPath,
      normalizedPointer,
      0,
      inferPointerPosition(normalizedPointer)
    )
  );
  const stats = expander.getStats();
  const entry = { value, nodeVisits: stats.nodeVisits, expandedBytes: stats.expandedBytes };

  subtreeCache.set(cacheKey, entry);
  if (subtreeCache.size > MAX_SUBTREE_CACHE_ENTRIES) {
    subtreeCache.delete(subtreeCache.keys().next().value!);
  }

  return {
    pointer: normalizedPointer,
    value,
    nodeVisits: stats.nodeVisits,
    expandedBytes: stats.expandedBytes,
    fromCache: false,
  };
}
