import { isRecord } from './json.js';

export type DiffClassification = 'breaking' | 'non_breaking';

export interface SpecDiffChange {
  classification: DiffClassification;
  code: string;
  endpoint: string;
  location?: string;
  message: string;
}

export interface NormalizedSchemaInfo {
  coreType: string;
  nullable: boolean;
  effectiveSchema: unknown;
}

export type ObjectShape = { properties: Map<string, unknown>; required: Set<string> };
export type ShapeCache = WeakMap<object, ObjectShape>;

function isNullOnlySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t): t is string => typeof t === 'string');
    return types.length > 0 && types.every((t) => t === 'null');
  }
  return false;
}

export function inspectSchema(
  schema: unknown,
  depth = 0,
  seen = new Set<object>(),
  shapeCache?: ShapeCache
): NormalizedSchemaInfo {
  if (typeof schema === 'boolean') {
    return { coreType: schema ? 'any' : 'never', nullable: false, effectiveSchema: schema };
  }
  if (!isRecord(schema) || depth > 8 || seen.has(schema)) {
    return { coreType: 'unknown', nullable: false, effectiveSchema: schema };
  }
  seen.add(schema);
  try {
    let nullable = schema.nullable === true;

    if (typeof schema.type === 'string') {
      if (schema.type === 'null') nullable = true;
      return { coreType: schema.type, nullable, effectiveSchema: schema };
    }

    if (Array.isArray(schema.type)) {
      const types = schema.type.filter((t): t is string => typeof t === 'string');
      if (types.includes('null')) nullable = true;
      const nonNullTypes = types.filter((t) => t !== 'null');
      if (nonNullTypes.length > 0) {
        return {
          coreType: [...new Set(nonNullTypes)].sort().join('|'),
          nullable,
          effectiveSchema: schema,
        };
      }
      if (types.includes('null')) {
        return { coreType: 'null', nullable: true, effectiveSchema: schema };
      }
      return { coreType: 'unknown', nullable, effectiveSchema: schema };
    }

    if (isRecord(schema.properties)) {
      return { coreType: 'object', nullable, effectiveSchema: schema };
    }
    if (schema.items !== undefined) {
      return { coreType: 'array', nullable, effectiveSchema: schema };
    }

    const unionKind = Array.isArray(schema.oneOf) ? 'oneOf' : Array.isArray(schema.anyOf) ? 'anyOf' : null;
    if (unionKind) {
      const branches = schema[unionKind] as unknown[];
      const hasNullBranch = branches.some((b) => isNullOnlySchema(b));
      if (hasNullBranch) nullable = true;
      const nonNullBranches = branches.filter((b) => !isNullOnlySchema(b));
      if (nonNullBranches.length === 0 && hasNullBranch) {
        return { coreType: 'null', nullable: true, effectiveSchema: schema };
      }
      if (nonNullBranches.length === 1 && hasNullBranch) {
        const inner = inspectSchema(nonNullBranches[0], depth + 1, seen, shapeCache);
        return {
          coreType: inner.coreType,
          nullable: true,
          effectiveSchema: inner.effectiveSchema,
        };
      }
      return { coreType: unionKind, nullable, effectiveSchema: schema };
    }

    if (Array.isArray(schema.allOf)) {
      const branchInfos = schema.allOf.map((branch) => inspectSchema(branch, depth + 1, seen, shapeCache));
      if (branchInfos.length > 0 && branchInfos.every((b) => b.nullable)) {
        nullable = true;
      }
      if (mergeObjectShape(schema, 0, new Set(), shapeCache).properties.size > 0) {
        return { coreType: 'object', nullable, effectiveSchema: schema };
      }
      const typed = branchInfos.map((b) => b.coreType).filter((t) => t !== 'unknown');
      if (typed.length > 0) {
        const uniqueTypes = new Set(typed);
        if (uniqueTypes.size === 1) {
          return { coreType: typed[0]!, nullable, effectiveSchema: schema };
        }
        if (uniqueTypes.has('object')) {
          return { coreType: 'object', nullable, effectiveSchema: schema };
        }
      }
      return { coreType: 'allOf', nullable, effectiveSchema: schema };
    }

    return { coreType: 'unknown', nullable, effectiveSchema: schema };
  } finally {
    seen.delete(schema);
  }
}

export function mergeObjectShape(
  schema: unknown,
  depth = 0,
  seen = new Set<object>(),
  cache?: ShapeCache
): ObjectShape {
  if (depth > 4 || !isRecord(schema) || seen.has(schema)) {
    return { properties: new Map(), required: new Set() };
  }
  if (cache && seen.size === 0) {
    const cached = cache.get(schema);
    if (cached) return cached;
  }
  const properties = new Map<string, unknown>();
  const required = new Set<string>();
  seen.add(schema);
  try {
    if (isRecord(schema.properties)) {
      for (const [k, v] of Object.entries(schema.properties)) properties.set(k, v);
    }
    if (Array.isArray(schema.required)) {
      for (const r of schema.required) {
        if (typeof r === 'string') required.add(r);
      }
    }
    if (Array.isArray(schema.allOf)) {
      for (const branch of schema.allOf) {
        const sub = mergeObjectShape(branch, depth + 1, seen, cache);
        for (const [k, v] of sub.properties) properties.set(k, v);
        for (const r of sub.required) required.add(r);
      }
    }
  } finally {
    seen.delete(schema);
  }
  const result = { properties, required };
  if (cache && seen.size === 0) {
    cache.set(schema, result);
  }
  return result;
}

export function unionBranchSignature(schema: unknown, shapeCache?: ShapeCache): string {
  const info = inspectSchema(schema, 0, new Set(), shapeCache);
  if (info.coreType === 'object' && isRecord(info.effectiveSchema)) {
    const shape = mergeObjectShape(info.effectiveSchema, 0, new Set(), shapeCache);
    const props = [...shape.properties.keys()].sort().join(',');
    const req = [...shape.required].sort().join(',');
    return `object{${props}|req:${req}}`;
  }
  if (isRecord(info.effectiveSchema) && Array.isArray(info.effectiveSchema.enum)) {
    const vals = info.effectiveSchema.enum.map((v) => JSON.stringify(v)).sort().join(',');
    return `${info.coreType}:enum[${vals}]`;
  }
  return info.nullable ? `${info.coreType}|null` : info.coreType;
}

export function diffValidationConstraints(
  effBase: Record<string, unknown>,
  effTarget: Record<string, unknown>,
  direction: 'request' | 'response',
  endpoint: string,
  loc: string,
  record: (change: SpecDiffChange) => void
): void {
  const recordConstraint = (tightened: boolean, name: string, detail: string) => {
    const isBreaking = direction === 'request' ? tightened : !tightened;
    const code =
      direction === 'request'
        ? tightened
          ? 'REQUEST_CONSTRAINT_TIGHTENED'
          : 'REQUEST_CONSTRAINT_RELAXED'
        : tightened
          ? 'RESPONSE_CONSTRAINT_TIGHTENED'
          : 'RESPONSE_CONSTRAINT_RELAXED';
    record({
      classification: isBreaking ? 'breaking' : 'non_breaking',
      code,
      endpoint,
      location: loc,
      message: `${direction} schema constraint '${name}' at '${loc}' ${detail}.`,
    });
  };

  for (const key of ['minLength', 'minimum', 'minItems'] as const) {
    const b = typeof effBase[key] === 'number' ? effBase[key] : undefined;
    const t = typeof effTarget[key] === 'number' ? effTarget[key] : undefined;
    if (b === t) continue;
    if (b === undefined && t !== undefined) {
      recordConstraint(true, key, `was added (${t})`);
    } else if (b !== undefined && t === undefined) {
      recordConstraint(false, key, `was removed (was ${b})`);
    } else if (b !== undefined && t !== undefined) {
      recordConstraint(t > b, key, `changed from ${b} to ${t}`);
    }
  }

  for (const key of ['maxLength', 'maximum', 'maxItems'] as const) {
    const b = typeof effBase[key] === 'number' ? effBase[key] : undefined;
    const t = typeof effTarget[key] === 'number' ? effTarget[key] : undefined;
    if (b === t) continue;
    if (b === undefined && t !== undefined) {
      recordConstraint(true, key, `was added (${t})`);
    } else if (b !== undefined && t === undefined) {
      recordConstraint(false, key, `was removed (was ${b})`);
    } else if (b !== undefined && t !== undefined) {
      recordConstraint(t < b, key, `changed from ${b} to ${t}`);
    }
  }

  for (const [key, higherTightens] of [
    ['exclusiveMinimum', true],
    ['exclusiveMaximum', false],
  ] as const) {
    const b = effBase[key];
    const t = effTarget[key];
    if (b === t) continue;
    if (typeof b === 'number' || typeof t === 'number') {
      const bn = typeof b === 'number' ? b : undefined;
      const tn = typeof t === 'number' ? t : undefined;
      if (bn === undefined && tn !== undefined) {
        recordConstraint(true, key, `was added (${tn})`);
      } else if (bn !== undefined && tn === undefined) {
        recordConstraint(false, key, `was removed (was ${bn})`);
      } else if (bn !== undefined && tn !== undefined) {
        recordConstraint(higherTightens ? tn > bn : tn < bn, key, `changed from ${bn} to ${tn}`);
      }
    } else if (typeof b === 'boolean' || typeof t === 'boolean') {
      const bb = b === true;
      const tb = t === true;
      if (bb !== tb) {
        recordConstraint(tb, key, tb ? 'was enabled' : 'was disabled');
      }
    }
  }

  const bUnique = effBase.uniqueItems === true;
  const tUnique = effTarget.uniqueItems === true;
  if (bUnique !== tUnique) {
    recordConstraint(tUnique, 'uniqueItems', tUnique ? 'was enabled' : 'was disabled');
  }

  for (const key of ['pattern', 'format', 'multipleOf'] as const) {
    const b = effBase[key];
    const t = effTarget[key];
    if (b === t) continue;
    if (b === undefined && t !== undefined) {
      recordConstraint(true, key, `was added (${JSON.stringify(t)})`);
    } else if (b !== undefined && t === undefined) {
      recordConstraint(false, key, `was removed (was ${JSON.stringify(b)})`);
    } else {
      record({
        classification: 'breaking',
        code: direction === 'request' ? 'REQUEST_CONSTRAINT_CHANGED' : 'RESPONSE_CONSTRAINT_CHANGED',
        endpoint,
        location: loc,
        message: `${direction} schema constraint '${key}' at '${loc}' changed from ${JSON.stringify(b)} to ${JSON.stringify(t)}.`,
      });
    }
  }
}
