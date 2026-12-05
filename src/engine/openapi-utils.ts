import { isRecord } from './json.js';

export interface SpecMetadataSummary {
  title: string;
  version: string;
  openapiVersion: string;
}

/** Extracts normalized title, version, and OpenAPI/Swagger specification version. */
export function extractSpecMetadata(spec: Record<string, unknown>): SpecMetadataSummary {
  const info = isRecord(spec.info) ? spec.info : {};
  const title = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'Untitled API';
  const version = typeof info.version === 'string' && info.version.trim() ? info.version.trim() : 'unknown';
  const openapiVersion =
    typeof spec.openapi === 'string'
      ? spec.openapi
      : typeof spec.swagger === 'string'
        ? spec.swagger
        : 'unknown';
  return { title, version, openapiVersion };
}

/** Merges path-level and operation-level parameters keyed by `in:name` (operation overrides path). */
export function mergeOperationParameters(
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>
): Map<string, Record<string, unknown>> {
  const merged = new Map<string, Record<string, unknown>>();
  const add = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (isRecord(item) && typeof item.name === 'string' && typeof item.in === 'string') {
        merged.set(`${item.in}:${item.name}`, item);
      }
    }
  };
  add(pathItem.parameters);
  add(operation.parameters);
  return merged;
}

/** Extracts sorted security scheme names from an OpenAPI `security` requirement array. */
export function extractSecuritySchemeNames(securityField: unknown): string[] | undefined {
  if (!Array.isArray(securityField)) return undefined;
  const schemes = new Set<string>();
  for (const requirement of securityField) {
    if (!isRecord(requirement)) continue;
    for (const schemeName of Object.keys(requirement)) {
      if (schemeName.trim()) schemes.add(schemeName);
    }
  }
  return [...schemes].sort();
}

/** Returns true when a response key denotes a 4xx/5xx error status code. */
export function isErrorStatusCode(code: string): boolean {
  return /^[45](?:\d{2}|xx)$/i.test(code.trim());
}
