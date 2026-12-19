import { statSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { HTTP_METHODS, buildEndpointIndex, type EndpointIndex } from './index-builder.js';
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
  resolveLocalSpecFile,
  resolvePointer,
  resolveSpecLimits,
  type FileFingerprint,
  type FileSnapshot,
  type LoadOpenApiSpecOptions,
  type SpecLimits,
} from './spec-loader.js';

export interface CachedSubtreeEntry {
  value: unknown;
  nodeVisits: number;
  expandedBytes: number;
}

export interface RawOpenApiDocument {
  entryPath: string;
  rootDir: string;
  entryDoc: Record<string, unknown>;
  schema31: boolean;
  entryFingerprint: FileFingerprint;
  sourceLocations: Readonly<Record<string, SourceLocation>>;
  parseFile: (canonicalPath: string) => unknown;
  locations: Map<string, string>;
  subtreeCache?: Map<string, CachedSubtreeEntry>;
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
  subtreeCache: Map<string, CachedSubtreeEntry>;
}

const MAX_SUBTREE_CACHE_ENTRIES = 64;

const rawDocCache = new Map<string, CachedRawDoc>();

export function clearLazySpecCache(): void {
  rawDocCache.clear();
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
    let fresh = true;
    try {
      for (const [snapPath, prevSnap] of existing.snapshots.entries()) {
        const st = statSync(snapPath);
        const statMatch =
          st.mtimeMs === prevSnap.fingerprint.mtimeMs &&
          st.ctimeMs === prevSnap.fingerprint.ctimeMs &&
          st.size === prevSnap.fingerprint.size;
        if (!statMatch) {
          const currentSnap = readBoundedFileSnapshot(snapPath, limits.maxSpecBytes, limits.maxSpecBytes);
          if (currentSnap.fingerprint.sha256 !== prevSnap.fingerprint.sha256) {
            fresh = false;
            break;
          }
        }
      }
      if (fresh) {
        fresh = [...existing.locations].every(([alias, canonical]) =>
          resolveLocalSpecFile(alias, root, root)?.canonical === canonical
        );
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

  const entrySnap = readBoundedFileSnapshot(entry, limits.maxSpecBytes, limits.maxSpecBytes);
  const state: CachedRawDoc = {
    rootDir: root,
    entryPath: entry,
    schema31: false,
    entryFingerprint: entrySnap.fingerprint,
    parsedFiles: new Map(),
    fileSourceLocations: new Map(),
    snapshots: new Map([[entry, entrySnap]]),
    locations: new Map(),
    subtreeCache: new Map(),
  };

  const parseSnapshot = (path: string, snap: FileSnapshot): unknown => {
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

  const entryDoc = parseSnapshot(entry, entrySnap);
  if (!isRecord(entryDoc)) {
    throw new Error(`SPEC_PARSE_ERROR: Entry specification '${entry}' must be an object.`);
  }
  state.schema31 = typeof entryDoc.openapi === 'string' && /^3\.(?:[1-9]|\d{2,})\./.test(entryDoc.openapi);

  rawDocCache.set(cacheId, state);
  while (rawDocCache.size > limits.maxCachedSpecs) {
    const oldestKey = rawDocCache.keys().next().value;
    if (oldestKey === undefined) break;
    rawDocCache.delete(oldestKey);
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
    try {
      const relFile = relative(root, canonicalPath).replace(/\\/g, '/');
      const parsed = parseDocumentWithLocations(snap.content, relFile);
      usedBytes += snap.size;
      state.snapshots.set(canonicalPath, snap);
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
    subtreeCache: state.subtreeCache,
    fromCache,
  };
}

function resolveShallowRefNode(
  node: unknown,
  rawDoc: RawOpenApiDocument,
  currentFile = rawDoc.entryPath,
  maxHops = 8
): { value: unknown; file: string } {
  let cursor = node;
  let file = currentFile;
  const seen = new Set<object>();
  for (let hop = 0; hop < maxHops; hop++) {
    if (!isRecord(cursor) || typeof cursor.$ref !== 'string') return { value: cursor, file };
    if (seen.has(cursor)) return { value: cursor, file };
    seen.add(cursor);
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
  return { value: cursor, file };
}

const rawEndpointSummaryCache = new WeakMap<object, EndpointIndex>();
const HTTP_METHOD_SET = new Set<string>(HTTP_METHODS);

/**
 * Builds the endpoint summary index from a raw OpenAPI document in O(endpoints) without
 * expanding deep nested schemas on unrelated endpoints.
 */
export function buildRawEndpointSummary(rawDoc: RawOpenApiDocument): EndpointIndex {
  const entry = rawDoc.entryDoc;
  const cached = rawEndpointSummaryCache.get(entry);
  if (cached) return cached;

  const rawPaths = isRecord(entry.paths) ? entry.paths : {};
  const shallowPaths: Record<string, unknown> = {};

  for (const [pathKey, rawPathItem] of Object.entries(rawPaths)) {
    const resolvedPath = resolveShallowRefNode(rawPathItem, rawDoc);
    const resolvedPathItem = resolvedPath.value;
    if (!isRecord(resolvedPathItem)) {
      shallowPaths[pathKey] = resolvedPathItem;
      continue;
    }

    const shallowItem: Record<string, unknown> = { ...resolvedPathItem };
    for (const [key, value] of Object.entries(resolvedPathItem)) {
      if (!HTTP_METHOD_SET.has(key.toLowerCase()) || !isRecord(value)) continue;
      let opFile = resolvedPath.file;
      if (typeof value.$ref === 'string') {
        const resolvedOp = resolveShallowRefNode(value, rawDoc, resolvedPath.file);
        shallowItem[key] = resolvedOp.value;
        opFile = resolvedOp.file;
      }
      const opObj = shallowItem[key];
      if (isRecord(opObj) && isRecord(opObj.responses)) {
        const nextResponses: Record<string, unknown> = { ...opObj.responses };
        for (const [code, resp] of Object.entries(opObj.responses)) {
          if (isRecord(resp) && typeof resp.$ref === 'string') {
            nextResponses[code] = resolveShallowRefNode(resp, rawDoc, opFile).value;
          }
        }
        shallowItem[key] = { ...opObj, responses: nextResponses };
      }
    }
    shallowPaths[pathKey] = shallowItem;
  }

  const index = buildEndpointIndex(
    { ...entry, paths: shallowPaths },
    rawDoc.entryPath,
    rawDoc.sourceLocations
  );
  rawEndpointSummaryCache.set(entry, index);
  return index;
}

function resolvePointerSubtreeTarget(
  rawDoc: RawOpenApiDocument,
  pointer: string,
  normalizedPointer: string
): { value: unknown; file: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(normalizedPointer);
  } catch {
    throw new Error(`INVALID_POINTER: '${pointer}': Invalid URI encoding in JSON Pointer.`);
  }
  if (decoded === '') {
    return { value: rawDoc.entryDoc, file: rawDoc.entryPath };
  }
  if (!decoded.startsWith('/')) {
    throw new Error(`INVALID_POINTER: '${pointer}': Fragment must use a JSON Pointer starting with "/".`);
  }

  let cursor: unknown = rawDoc.entryDoc;
  let currentFile = rawDoc.entryPath;

  for (const segment of decoded.slice(1).split('/')) {
    if (/~(?![01])/.test(segment)) {
      throw new Error(`INVALID_POINTER: '${pointer}': Invalid pointer escape in '${segment}'.`);
    }
    if (isRecord(cursor) && typeof cursor.$ref === 'string') {
      const resolved = resolveShallowRefNode(cursor, rawDoc, currentFile);
      cursor = resolved.value;
      currentFile = resolved.file;
    }
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cursor) && /^(0|[1-9]\d*)$/.test(key) && Number(key) < cursor.length) {
      cursor = cursor[Number(key)];
    } else if (isRecord(cursor) && Object.hasOwn(cursor, key)) {
      cursor = cursor[key];
    } else {
      throw new Error(`INVALID_POINTER: '${pointer}': Unresolved JSON Pointer segment '${key}'.`);
    }
  }

  return { value: cursor, file: currentFile };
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
  const docSubtreeCache = rawDoc.subtreeCache;
  const cached = docSubtreeCache?.get(normalizedPointer);
  if (cached && docSubtreeCache) {
    docSubtreeCache.delete(normalizedPointer);
    docSubtreeCache.set(normalizedPointer, cached);
    return { pointer: normalizedPointer, ...cached, fromCache: true };
  }

  const resolvedTarget = resolvePointerSubtreeTarget(rawDoc, pointer, normalizedPointer);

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
      resolvedTarget.file,
      normalizedPointer,
      0,
      inferPointerPosition(normalizedPointer)
    )
  );
  const stats = expander.getStats();
  const entry = { value, nodeVisits: stats.nodeVisits, expandedBytes: stats.expandedBytes };

  if (docSubtreeCache) {
    const existing = docSubtreeCache.get(normalizedPointer);
    if (existing) docSubtreeCache.delete(normalizedPointer);
    docSubtreeCache.set(normalizedPointer, entry);
    const maxSubtreeCacheBytes = limits.maxSpecBytes * 2;
    let totalBytes = 0;
    for (const cachedEntry of docSubtreeCache.values()) {
      totalBytes += cachedEntry.expandedBytes;
    }
    while (
      docSubtreeCache.size > MAX_SUBTREE_CACHE_ENTRIES ||
      (docSubtreeCache.size > 1 && totalBytes > maxSubtreeCacheBytes)
    ) {
      const oldest = docSubtreeCache.entries().next().value;
      if (!oldest) break;
      docSubtreeCache.delete(oldest[0]);
      totalBytes -= oldest[1].expandedBytes;
    }
  }

  return {
    pointer: normalizedPointer,
    value,
    nodeVisits: stats.nodeVisits,
    expandedBytes: stats.expandedBytes,
    fromCache: false,
  };
}
