import { dirname, relative } from 'node:path';
import { HTTP_METHODS } from './index-builder.js';
import { isRecord } from './json.js';
import { extractSecuritySchemeNames, isErrorStatusCode } from './openapi-utils.js';
import { escapeJsonPointer, parseDocumentWithLocations, type SourceLocation } from './source-map.js';
import {
  assertWorkspaceRoot,
  findOpenApiSpecFile,
  readBoundedFileSnapshot,
  resolveJsonPointerSafe,
  resolveSafeSpecPath,
  resolveSpecLimits,
  type LoadOpenApiSpecOptions,
} from './spec-loader.js';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface SpecDiagnosticIssue {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  pointer?: string;
  location?: SourceLocation;
}

export interface SpecDiagnosticsReport {
  valid: boolean;
  specPath: string;
  summary: {
    errors: number;
    warnings: number;
    info: number;
    totalIssues: number;
    truncated: boolean;
  };
  issues: SpecDiagnosticIssue[];
}

const MAX_DIAGNOSTIC_ISSUES = 200;
const MAX_DIAGNOSTIC_DEPTH = 128;
const MUTATING_HTTP_METHODS = new Set(['post', 'put', 'patch', 'delete']);

function extractPathTemplateParams(pathKey: string): string[] {
  const params: string[] = [];
  const regex = /\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(pathKey)) !== null) {
    const name = match[1]?.trim();
    if (name) params.push(name);
  }
  return params;
}

/**
 * Performs a non-throwing, multi-issue structural & contract diagnostic pass on an OpenAPI spec.
 * Enforces the same workspace boundary, `O_NOFOLLOW`, cumulative byte (`MAX_SPEC_BYTES`),
 * and file-count (`MAX_SPEC_FILES`) bounds as `loadOpenApiSpec`.
 */
export function diagnoseOpenApiSpec(options: LoadOpenApiSpecOptions = {}): SpecDiagnosticsReport {
  const limits = resolveSpecLimits();
  const rootInput = options.rootDir?.trim() || process.cwd();
  const rootReal = assertWorkspaceRoot(rootInput, options.allowedRootDir);
  const entryPath = findOpenApiSpecFile(rootInput, options.specPath);
  const relEntry = relative(rootReal, entryPath).replace(/\\/g, '/');

  const errorIssues: SpecDiagnosticIssue[] = [];
  const advisoryIssues: SpecDiagnosticIssue[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalInfo = 0;
  let truncated = false;
  const pushIssue = (issue: SpecDiagnosticIssue) => {
    if (issue.severity === 'error') {
      totalErrors++;
      if (errorIssues.length >= MAX_DIAGNOSTIC_ISSUES) {
        truncated = true;
        return;
      }
      errorIssues.push(issue);
      return;
    }
    if (issue.severity === 'warning') totalWarnings++;
    else totalInfo++;
    if (errorIssues.length + advisoryIssues.length >= MAX_DIAGNOSTIC_ISSUES) {
      truncated = true;
      return;
    }
    advisoryIssues.push(issue);
  };
  const buildReport = (): SpecDiagnosticsReport => {
    const remainingForAdvisory = Math.max(0, MAX_DIAGNOSTIC_ISSUES - errorIssues.length);
    if (advisoryIssues.length > remainingForAdvisory) {
      truncated = true;
    }
    const issues = [...errorIssues, ...advisoryIssues.slice(0, remainingForAdvisory)];
    return finalizeReport(entryPath, issues, {
      errors: totalErrors,
      warnings: totalWarnings,
      info: totalInfo,
      truncated,
    });
  };

  const parsedCache = new Map<string, { value: unknown; locations: Map<string, SourceLocation> } | { error: string }>();
  let remainingBytes = limits.maxSpecBytes;
  let loadedFiles = 0;

  function loadRawFile(canonicalPath: string): { value: unknown; locations: Map<string, SourceLocation> } | { error: string } {
    const cached = parsedCache.get(canonicalPath);
    if (cached) return cached;
    if (loadedFiles >= limits.maxSpecFiles) {
      const res = { error: `SPEC_LIMIT: At most ${limits.maxSpecFiles} source files are supported.` };
      parsedCache.set(canonicalPath, res);
      return res;
    }
    try {
      const file = readBoundedFileSnapshot(canonicalPath, remainingBytes, limits.maxSpecBytes);
      remainingBytes -= file.size;
      loadedFiles++;
      const rel = relative(rootReal, canonicalPath).replace(/\\/g, '/');
      const parsed = parseDocumentWithLocations(file.content, rel);
      parsedCache.set(canonicalPath, parsed);
      return parsed;
    } catch (err) {
      const res = { error: err instanceof Error ? err.message.slice(0, 300) : String(err) };
      parsedCache.set(canonicalPath, res);
      return res;
    }
  }

  const entryParsed = loadRawFile(entryPath);
  if ('error' in entryParsed) {
    pushIssue({
      severity: 'error',
      code: 'SPEC_PARSE_ERROR',
      message: entryParsed.error,
      location: { file: relEntry, line: 1, col: 1 },
    });
    return buildReport();
  }

  if (!isRecord(entryParsed.value)) {
    pushIssue({
      severity: 'error',
      code: 'SPEC_PARSE_ERROR',
      message: 'Root OpenAPI document must be a YAML/JSON object.',
      location: { file: relEntry, line: 1, col: 1 },
    });
    return buildReport();
  }

  const doc = entryParsed.value;
  const locMap = entryParsed.locations;

  if (typeof doc.openapi !== 'string' && typeof doc.swagger !== 'string') {
    pushIssue({
      severity: 'error',
      code: 'MISSING_OPENAPI_VERSION',
      message: 'Document must declare either an "openapi" (3.x) or "swagger" ("2.0") version field.',
      pointer: '',
    });
  }

  if (!isRecord(doc.info) || typeof doc.info.title !== 'string' || !doc.info.title.trim()) {
    pushIssue({
      severity: 'warning',
      code: 'MISSING_INFO_TITLE',
      message: 'Document should declare a non-empty "info.title".',
      pointer: '/info',
    });
  }

  // 1. Walk raw document (and any referenced external files) to detect broken/remote/escaping $refs.
  const MAX_REF_HOPS = 8;
  let visits = 0;
  let scanTruncatedReason: string | undefined;
  let refHopLimitReported = false;
  const seenObjects = new WeakSet<object>();
  const scannedExternalFiles = new Set<string>([entryPath]);
  function scanRefs(
    node: unknown,
    pointer: string,
    depth: number,
    inLiteral: boolean,
    currentFile: string,
    currentDoc: unknown,
    currentLocMap: Map<string, SourceLocation>,
  ): void {
    if (++visits > limits.maxNodeVisits) {
      truncated = true;
      scanTruncatedReason ??= `Diagnostic scan exceeded maxNodeVisits (${limits.maxNodeVisits}); remaining nodes were skipped.`;
      return;
    }
    if (depth > MAX_DIAGNOSTIC_DEPTH) {
      truncated = true;
      scanTruncatedReason ??= `Diagnostic scan exceeded MAX_DIAGNOSTIC_DEPTH (${MAX_DIAGNOSTIC_DEPTH}); deeper nodes were skipped.`;
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seenObjects.has(node)) return;
    seenObjects.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        scanRefs(node[i], `${pointer}/${i}`, depth + 1, inLiteral, currentFile, currentDoc, currentLocMap);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    const inExamplesEntry = /(?:^|\/)examples\/[^/]+$/.test(pointer);
    if (!inLiteral && typeof record.$ref === 'string') {
      const ref = record.$ref.trim();
      const hash = ref.indexOf('#');
      const filePart = hash < 0 ? ref : ref.slice(0, hash);
      const fragment = hash < 0 ? '' : ref.slice(hash + 1);
      const nearestLoc = findNearestLocation(currentLocMap, pointer);

      let targetDoc: unknown = currentDoc;
      let targetFile = currentFile;
      let targetLocMap = currentLocMap;
      let targetLoadFailed = false;
      if (filePart) {
        try {
          const targetCanonical = resolveSafeSpecPath(filePart, rootReal, dirname(currentFile), rootInput);
          const loadedTarget = loadRawFile(targetCanonical);
          if ('error' in loadedTarget) {
            pushIssue({
              severity: 'error',
              code: 'REF_PARSE_ERROR',
              message: `Referenced file '${filePart}' failed to parse: ${loadedTarget.error}`,
              pointer,
              ...(nearestLoc ? { location: nearestLoc } : {}),
            });
            targetLoadFailed = true;
          } else {
            targetDoc = loadedTarget.value;
            targetFile = targetCanonical;
            targetLocMap = loadedTarget.locations;
            if (!scannedExternalFiles.has(targetCanonical)) {
              scannedExternalFiles.add(targetCanonical);
              scanRefs(targetDoc, '', depth + 1, false, targetFile, targetDoc, targetLocMap);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.startsWith('REMOTE_REF_DENIED:')
            ? 'REMOTE_REF_DENIED'
            : msg.startsWith('PATH_TRAVERSAL_DENIED:')
              ? 'PATH_TRAVERSAL_DENIED'
              : 'BROKEN_REF';
          pushIssue({
            severity: 'error',
            code,
            message: `Broken $ref '${ref}': ${msg}`,
            pointer,
            ...(nearestLoc ? { location: nearestLoc } : {}),
          });
          targetLoadFailed = true;
        }
      }

      if (!targetLoadFailed) {
        const resolved = resolveJsonPointerSafe(targetDoc, fragment);
        if (!resolved.ok) {
          pushIssue({
            severity: 'error',
            code: 'BROKEN_REF',
            message: `Unresolved $ref '${ref}': ${resolved.reason}`,
            pointer,
            ...(nearestLoc ? { location: nearestLoc } : {}),
          });
        }
      }
      // Also scan OpenAPI 3.1 sibling keywords on the $ref object.
      for (const [key, val] of Object.entries(record)) {
        if (key === '$ref') continue;
        const nextLiteral = inLiteral || key === 'example' || (key === 'value' && inExamplesEntry) || key.startsWith('x-');
        scanRefs(val, `${pointer}/${escapeJsonPointer(key)}`, depth + 1, nextLiteral, currentFile, currentDoc, currentLocMap);
      }
      return;
    }

    for (const [key, val] of Object.entries(record)) {
      const nextLiteral = inLiteral || key === 'example' || (key === 'value' && inExamplesEntry) || key.startsWith('x-');
      scanRefs(val, `${pointer}/${escapeJsonPointer(key)}`, depth + 1, nextLiteral, currentFile, currentDoc, currentLocMap);
    }
  }

  scanRefs(doc, '', 0, false, entryPath, doc, locMap);
  if (scanTruncatedReason) {
    truncated = true;
    pushIssue({
      severity: 'warning',
      code: 'DIAGNOSTIC_SCAN_TRUNCATED',
      message: scanTruncatedReason,
    });
  }

  // 2. Semantic & contract quality checks across paths/operations.
  const securitySchemes = new Set<string>(
    Object.keys(
      isRecord(doc.components) && isRecord(doc.components.securitySchemes)
        ? doc.components.securitySchemes
        : isRecord(doc.securityDefinitions)
          ? doc.securityDefinitions
          : {}
    )
  );

  const usedSecuritySchemes = new Set<string>();
  const checkSecurity = (secField: unknown, pointer: string, location?: SourceLocation) => {
    if (!Array.isArray(secField)) return;
    for (const req of secField) {
      if (!isRecord(req)) continue;
      for (const schemeName of Object.keys(req)) {
        usedSecuritySchemes.add(schemeName);
        if (!securitySchemes.has(schemeName)) {
          pushIssue({
            severity: 'error',
            code: 'UNKNOWN_SECURITY_SCHEME',
            message: `Security scheme '${schemeName}' is not declared in components.securitySchemes.`,
            pointer,
            ...(location ? { location } : {}),
          });
        }
      }
    }
  };

  checkSecurity(doc.security, '/security', locMap.get('/security'));
  const globalSecurity = extractSecuritySchemeNames(doc.security);

  const resolveRefWithFile = (
    candidate: unknown,
    initialFile = entryPath,
    initialDoc: unknown = doc,
  ): { value: Record<string, unknown>; file: string; doc: unknown } | undefined => {
    let current: unknown = candidate;
    let currentFile = initialFile;
    let currentDoc = initialDoc;
    const seen = new Set<object>();

    for (let depth = 0; depth < MAX_REF_HOPS; depth++) {
      if (!isRecord(current)) return undefined;
      if (seen.has(current)) return undefined;
      seen.add(current);
      if (typeof current.$ref !== 'string') return { value: current, file: currentFile, doc: currentDoc };

      const ref = current.$ref.trim();
      const hash = ref.indexOf('#');
      const filePart = hash < 0 ? ref : ref.slice(0, hash);
      const fragment = hash < 0 ? '' : ref.slice(hash + 1);

      let nextDoc = currentDoc;
      let nextFile = currentFile;
      if (filePart) {
        try {
          nextFile = resolveSafeSpecPath(filePart, rootReal, dirname(currentFile), rootInput);
          const loadedTarget = loadRawFile(nextFile);
          if ('error' in loadedTarget) return undefined;
          nextDoc = loadedTarget.value;
        } catch {
          return undefined;
        }
      }

      const resolved = resolveJsonPointerSafe(nextDoc, fragment);
      if (!resolved.ok) return undefined;
      current = resolved.value;
      currentFile = nextFile;
      currentDoc = nextDoc;
    }
    truncated = true;
    if (!refHopLimitReported) {
      refHopLimitReported = true;
      pushIssue({
        severity: 'warning',
        code: 'REF_HOP_LIMIT_EXCEEDED',
        message: `A $ref chain exceeded MAX_REF_HOPS (${MAX_REF_HOPS}); semantic checks for that node were skipped.`,
      });
    }
    return undefined;
  };

  const seenOperationIds = new Map<string, string>();
  const pathsObj = isRecord(doc.paths) ? doc.paths : {};

  for (const [pathKey, rawPathItem] of Object.entries(pathsObj)) {
    const resolvedPath = resolveRefWithFile(rawPathItem);
    if (!resolvedPath) continue;
    const pathItem = resolvedPath.value;
    const escapedPath = escapeJsonPointer(pathKey);
    const templateParams = extractPathTemplateParams(pathKey);

    const pathLevelPathParams = new Set<string>();
    if (Array.isArray(pathItem.parameters)) {
      for (const rawParam of pathItem.parameters) {
        const param = resolveRefWithFile(rawParam, resolvedPath.file, resolvedPath.doc)?.value;
        if (param && param.in === 'path' && typeof param.name === 'string') {
          pathLevelPathParams.add(param.name);
        }
      }
    }

    for (const httpMethod of HTTP_METHODS) {
      const resolvedOp = resolveRefWithFile(pathItem[httpMethod], resolvedPath.file, resolvedPath.doc);
      if (!resolvedOp) continue;
      const op = resolvedOp.value;
      const opPointer = `/paths/${escapedPath}/${httpMethod}`;
      const opLoc = locMap.get(opPointer) ?? locMap.get(`/paths/${escapedPath}`);
      const opLabel = `${httpMethod.toUpperCase()} ${pathKey}`;

      if (typeof op.operationId === 'string' && op.operationId.trim()) {
        const opId = op.operationId.trim();
        const existing = seenOperationIds.get(opId);
        if (existing) {
          pushIssue({
            severity: 'error',
            code: 'DUPLICATE_OPERATION_ID',
            message: `Duplicate operationId '${opId}' on ${opLabel} (already used by ${existing}).`,
            pointer: opPointer,
            ...(opLoc ? { location: opLoc } : {}),
          });
        } else {
          seenOperationIds.set(opId, opLabel);
        }
      }

      if (templateParams.length > 0) {
        const declared = new Set(pathLevelPathParams);
        if (Array.isArray(op.parameters)) {
          for (const rawParam of op.parameters) {
            const param = resolveRefWithFile(rawParam, resolvedOp.file, resolvedOp.doc)?.value;
            if (param && param.in === 'path' && typeof param.name === 'string') {
              declared.add(param.name);
            }
          }
        }
        for (const tpl of templateParams) {
          if (!declared.has(tpl)) {
            pushIssue({
              severity: 'error',
              code: 'UNDECLARED_PATH_PARAMETER',
              message: `Path template parameter '{${tpl}}' on ${opLabel} is not declared in parameters with in: "path".`,
              pointer: opPointer,
              ...(opLoc ? { location: opLoc } : {}),
            });
          }
        }
      }

      checkSecurity(op.security, `${opPointer}/security`, opLoc);
      const opSecurity = extractSecuritySchemeNames(op.security);
      const effectiveSecurity = opSecurity !== undefined ? opSecurity : globalSecurity;
      const requiresAuth = effectiveSecurity !== undefined && effectiveSecurity.length > 0;
      if (
        MUTATING_HTTP_METHODS.has(httpMethod) &&
        !requiresAuth &&
        opSecurity === undefined &&
        securitySchemes.size > 0
      ) {
        pushIssue({
          severity: 'warning',
          code: 'MUTATING_ENDPOINT_MISSING_SECURITY',
          message: `Mutating operation ${opLabel} declares no security requirement even though the spec defines securitySchemes. Add security or explicitly set security: [] if intentionally public.`,
          pointer: opPointer,
          ...(opLoc ? { location: opLoc } : {}),
        });
      }

      const responses = isRecord(op.responses) ? op.responses : {};
      const responseCodes = Object.keys(responses);
      const errorCodes = responseCodes.filter(isErrorStatusCode);
      if (requiresAuth && !responseCodes.some((c) => /^(?:401|403|4xx)$/i.test(c.trim()))) {
        pushIssue({
          severity: 'info',
          code: 'AUTH_ENDPOINT_MISSING_401_403',
          message: `Protected operation ${opLabel} declares security (${effectiveSecurity.join(', ')}) without a 401/403 response.`,
          pointer: opPointer,
          ...(opLoc ? { location: opLoc } : {}),
        });
      }
      if (errorCodes.length === 0) {
        pushIssue({
          severity: 'warning',
          code: 'MISSING_ERROR_CONTRACT',
          message: `Operation ${opLabel} declares no 4xx/5xx error responses.`,
          pointer: opPointer,
          ...(opLoc ? { location: opLoc } : {}),
        });
      } else {
        for (const code of errorCodes) {
          const resp = resolveRefWithFile(responses[code], resolvedOp.file, resolvedOp.doc)?.value;
          if (!resp) continue;
          const content = isRecord(resp.content) ? resp.content : undefined;
          const hasSchema =
            (content && Object.values(content).some((m) => isRecord(m) && (isRecord(m.schema) || typeof m.schema === 'boolean'))) ||
            (doc.swagger === '2.0' && isRecord(resp.schema));
          if (!hasSchema) {
            pushIssue({
              severity: 'warning',
              code: 'ERROR_RESPONSE_MISSING_SCHEMA',
              message: `Error response ${code} on ${opLabel} has no body schema declared.`,
              pointer: `${opPointer}/responses/${escapeJsonPointer(code)}`,
              ...(opLoc ? { location: opLoc } : {}),
            });
          }
        }
      }
    }
  }

  const securityBasePointer = isRecord(doc.components) && isRecord(doc.components.securitySchemes)
    ? '/components/securitySchemes'
    : '/securityDefinitions';
  for (const schemeName of securitySchemes) {
    if (!usedSecuritySchemes.has(schemeName)) {
      const pointer = `${securityBasePointer}/${escapeJsonPointer(schemeName)}`;
      pushIssue({
        severity: 'warning',
        code: 'UNUSED_SECURITY_SCHEME',
        message: `Security scheme '${schemeName}' is declared but never referenced by global or operation security requirements.`,
        pointer,
        ...(locMap.get(pointer) ? { location: locMap.get(pointer) } : {}),
      });
    }
  }

  return buildReport();
}

function findNearestLocation(locMap: Map<string, SourceLocation>, pointer: string): SourceLocation | undefined {
  let current = pointer;
  while (current.length > 0) {
    const hit = locMap.get(current);
    if (hit) return hit;
    const idx = current.lastIndexOf('/');
    if (idx <= 0) break;
    current = current.slice(0, idx);
  }
  return undefined;
}

function finalizeReport(
  specPath: string,
  issues: SpecDiagnosticIssue[],
  counts: { errors: number; warnings: number; info: number; truncated: boolean },
): SpecDiagnosticsReport {
  return {
    valid: counts.errors === 0,
    specPath,
    summary: {
      errors: counts.errors,
      warnings: counts.warnings,
      info: counts.info,
      totalIssues: counts.errors + counts.warnings + counts.info,
      truncated: counts.truncated,
    },
    issues,
  };
}
