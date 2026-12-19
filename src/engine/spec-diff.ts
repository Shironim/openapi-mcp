import { HTTP_METHODS } from './index-builder.js';
import { isRecord } from './json.js';
import { mergeOperationParameters } from './openapi-utils.js';

export type DiffClassification = 'breaking' | 'non_breaking';

export interface SpecDiffChange {
  classification: DiffClassification;
  code: string;
  endpoint: string;
  location?: string;
  message: string;
}

export interface SpecDiffReport {
  baseSpec?: string;
  targetSpec?: string;
  hasBreakingChanges: boolean;
  summary: {
    breakingCount: number;
    nonBreakingCount: number;
    addedEndpoints: number;
    removedEndpoints: number;
    totalChanges: number;
    truncated: boolean;
  };
  breaking: SpecDiffChange[];
  nonBreaking: SpecDiffChange[];
}

const MAX_DIFF_CHANGES_PER_BUCKET = 250;
const MAX_SCHEMA_DIFF_DEPTH = 6;

function isNullOnlySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t): t is string => typeof t === 'string');
    return types.length > 0 && types.every((t) => t === 'null');
  }
  return false;
}

interface NormalizedSchemaInfo {
  coreType: string;
  nullable: boolean;
  effectiveSchema: unknown;
}

function inspectSchema(schema: unknown, depth = 0, seen = new Set<object>()): NormalizedSchemaInfo {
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
        const inner = inspectSchema(nonNullBranches[0], depth + 1, seen);
        return {
          coreType: inner.coreType,
          nullable: true,
          effectiveSchema: inner.effectiveSchema,
        };
      }
      return { coreType: unionKind, nullable, effectiveSchema: schema };
    }

    if (Array.isArray(schema.allOf)) {
      const branchInfos = schema.allOf.map((branch) => inspectSchema(branch, depth + 1, seen));
      if (branchInfos.length > 0 && branchInfos.every((b) => b.nullable)) {
        nullable = true;
      }
      if (mergeObjectShape(schema).properties.size > 0) {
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

function mergeObjectShape(
  schema: unknown,
  depth = 0,
  seen = new Set<object>(),
  cache?: WeakMap<object, { properties: Map<string, unknown>; required: Set<string> }>
): {
  properties: Map<string, unknown>;
  required: Set<string>;
} {
  if (depth > 4 || !isRecord(schema) || seen.has(schema)) {
    return { properties: new Map(), required: new Set() };
  }
  if (depth === 0 && cache) {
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
  if (depth === 0 && cache) {
    cache.set(schema, result);
  }
  return result;
}

function unionBranchSignature(schema: unknown): string {
  const info = inspectSchema(schema);
  if (info.coreType === 'object' && isRecord(info.effectiveSchema)) {
    const shape = mergeObjectShape(info.effectiveSchema);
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

function diffValidationConstraints(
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

  // Lower-bound numeric constraints: adding or increasing tightens; removing or decreasing relaxes.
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

  // Upper-bound numeric constraints: adding or decreasing tightens; removing or increasing relaxes.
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

  // exclusiveMinimum / exclusiveMaximum (supports both OAS 3.1 numeric and OAS 3.0 boolean forms)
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

  // uniqueItems: false/undefined -> true tightens; true -> false/undefined relaxes.
  const bUnique = effBase.uniqueItems === true;
  const tUnique = effTarget.uniqueItems === true;
  if (bUnique !== tUnique) {
    recordConstraint(tUnique, 'uniqueItems', tUnique ? 'was enabled' : 'was disabled');
  }

  // pattern, format, multipleOf: adding tightens, removing relaxes, changing is breaking in both directions.
  for (const key of ['pattern', 'format', 'multipleOf'] as const) {
    const b = effBase[key];
    const t = effTarget[key];
    if (b === t) continue;
    if (b === undefined && t !== undefined) {
      recordConstraint(true, key, `was added (${JSON.stringify(t)})`);
    } else if (b !== undefined && t === undefined) {
      recordConstraint(false, key, `was removed (was ${JSON.stringify(b)})`);
    } else {
      // Changing pattern/format/multipleOf can reject previously valid values in either direction.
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

/**
 * Semantically compares two resolved OpenAPI specifications and classifies changes into
 * `breaking` vs `nonBreaking` using O(E + P + F) indexed lookups.
 * Caps `breaking` and `nonBreaking` independently so non-breaking volume never starves breaking detections.
 */
export function diffOpenApiSpecs(
  baseSpec: Record<string, unknown>,
  targetSpec: Record<string, unknown>,
  labels?: { base?: string; target?: string }
): SpecDiffReport {
  const breaking: SpecDiffChange[] = [];
  const nonBreaking: SpecDiffChange[] = [];
  let totalBreaking = 0;
  let totalNonBreaking = 0;
  let addedEndpoints = 0;
  let removedEndpoints = 0;
  let truncated = false;

  const record = (change: SpecDiffChange) => {
    if (change.classification === 'breaking') {
      totalBreaking++;
      if (breaking.length < MAX_DIFF_CHANGES_PER_BUCKET) {
        breaking.push(change);
      } else {
        truncated = true;
      }
      return;
    }
    totalNonBreaking++;
    if (nonBreaking.length < MAX_DIFF_CHANGES_PER_BUCKET) {
      nonBreaking.push(change);
    } else {
      truncated = true;
    }
  };

  function diffSchemas(
    baseSchema: unknown,
    targetSchema: unknown,
    direction: 'request' | 'response',
    endpoint: string,
    loc: string,
    depth: number
  ): void {
    if (depth > MAX_SCHEMA_DIFF_DEPTH) return;
    if (typeof baseSchema === 'string' && baseSchema.startsWith('[Circular:')) return;
    if (typeof targetSchema === 'string' && targetSchema.startsWith('[Circular:')) return;

    const baseInfo = inspectSchema(baseSchema);
    const targetInfo = inspectSchema(targetSchema);
    const baseType = baseInfo.coreType;
    const targetType = targetInfo.coreType;
    if (baseType !== 'unknown' && targetType !== 'unknown' && baseType !== targetType) {
      record({
        classification: 'breaking',
        code: direction === 'request' ? 'REQUEST_TYPE_CHANGED' : 'RESPONSE_TYPE_CHANGED',
        endpoint,
        location: loc,
        message: `${direction} schema type at '${loc}' changed from '${baseType}' to '${targetType}'.`,
      });
      return;
    }

    if (baseInfo.nullable !== targetInfo.nullable) {
      if (direction === 'response') {
        if (!baseInfo.nullable && targetInfo.nullable) {
          record({
            classification: 'breaking',
            code: 'RESPONSE_BECAME_NULLABLE',
            endpoint,
            location: loc,
            message: `Response schema at '${loc}' became nullable.`,
          });
        } else {
          record({
            classification: 'non_breaking',
            code: 'RESPONSE_NO_LONGER_NULLABLE',
            endpoint,
            location: loc,
            message: `Response schema at '${loc}' is no longer nullable.`,
          });
        }
      } else if (baseInfo.nullable && !targetInfo.nullable) {
        record({
          classification: 'breaking',
          code: 'REQUEST_NO_LONGER_NULLABLE',
          endpoint,
          location: loc,
          message: `Request schema at '${loc}' is no longer nullable.`,
        });
      } else {
        record({
          classification: 'non_breaking',
          code: 'REQUEST_BECAME_NULLABLE',
          endpoint,
          location: loc,
          message: `Request schema at '${loc}' became nullable.`,
        });
      }
    }

    const effBase = baseInfo.effectiveSchema;
    const effTarget = targetInfo.effectiveSchema;
    if (isRecord(effBase) && isRecord(effTarget)) {
      if (!Array.isArray(effBase.enum) && Array.isArray(effTarget.enum) && direction === 'request') {
        record({
          classification: 'breaking',
          code: 'REQUEST_ENUM_ADDED',
          endpoint,
          location: loc,
          message: `Request schema at '${loc}' now restricts values to an enum.`,
        });
      } else if (Array.isArray(effBase.enum) && !Array.isArray(effTarget.enum) && direction === 'response') {
        record({
          classification: 'breaking',
          code: 'RESPONSE_ENUM_REMOVED',
          endpoint,
          location: loc,
          message: `Response schema at '${loc}' no longer restricts values to an enum.`,
        });
      } else if (Array.isArray(effBase.enum) && Array.isArray(effTarget.enum)) {
        const baseEnums = new Set(effBase.enum.map((v) => JSON.stringify(v)));
        const targetEnums = new Set(effTarget.enum.map((v) => JSON.stringify(v)));
        if (direction === 'request') {
          for (const val of baseEnums) {
            if (!targetEnums.has(val)) {
              record({
                classification: 'breaking',
                code: 'REQUEST_ENUM_VALUE_REMOVED',
                endpoint,
                location: loc,
                message: `Request enum value ${val} removed at '${loc}'.`,
              });
            }
          }
        } else {
          for (const val of targetEnums) {
            if (!baseEnums.has(val)) {
              record({
                classification: 'breaking',
                code: 'RESPONSE_ENUM_VALUE_ADDED',
                endpoint,
                location: loc,
                message: `Response enum value ${val} added at '${loc}'.`,
              });
            }
          }
        }
      }

      // Validation constraints (minLength, maxLength, minimum, maximum, pattern, format, etc.)
      diffValidationConstraints(effBase, effTarget, direction, endpoint, loc, record);

      // Union branches (oneOf / anyOf with >= 2 non-null branches)
      if ((baseType === 'oneOf' || baseType === 'anyOf') && baseType === targetType) {
        const baseBranches = Array.isArray(effBase[baseType]) ? (effBase[baseType] as unknown[]) : [];
        const targetBranches = Array.isArray(effTarget[baseType]) ? (effTarget[baseType] as unknown[]) : [];
        const baseSigs = new Set(baseBranches.map((b) => unionBranchSignature(b)));
        const targetSigs = new Set(targetBranches.map((b) => unionBranchSignature(b)));
        if (direction === 'request') {
          for (const sig of baseSigs) {
            if (!targetSigs.has(sig)) {
              record({
                classification: 'breaking',
                code: 'REQUEST_UNION_BRANCH_REMOVED',
                endpoint,
                location: loc,
                message: `Request ${baseType} branch '${sig}' removed at '${loc}'.`,
              });
            }
          }
        } else {
          for (const sig of targetSigs) {
            if (!baseSigs.has(sig)) {
              record({
                classification: 'breaking',
                code: 'RESPONSE_UNION_BRANCH_ADDED',
                endpoint,
                location: loc,
                message: `Response ${baseType} branch '${sig}' added at '${loc}'.`,
              });
            }
          }
        }
      }

      // Array items
      if (baseType === 'array' && targetType === 'array' && effBase.items !== undefined && effTarget.items !== undefined) {
        diffSchemas(effBase.items, effTarget.items, direction, endpoint, `${loc}[]`, depth + 1);
      }

      // Object properties & required fields
      const baseShape = mergeObjectShape(effBase);
      const targetShape = mergeObjectShape(effTarget);
      if (baseShape.properties.size > 0 || targetShape.properties.size > 0) {
        for (const [prop, basePropSchema] of baseShape.properties) {
          const propLoc = `${loc}.${prop}`;
          if (!targetShape.properties.has(prop)) {
            record({
              classification: 'breaking',
              code: direction === 'request' ? 'REQUEST_PROPERTY_REMOVED' : 'RESPONSE_PROPERTY_REMOVED',
              endpoint,
              location: propLoc,
              message: `${direction} property '${prop}' removed at '${propLoc}'.`,
            });
            continue;
          }
          const wasReq = baseShape.required.has(prop);
          const isReq = targetShape.required.has(prop);
          if (direction === 'request' && !wasReq && isReq) {
            record({
              classification: 'breaking',
              code: 'REQUEST_PROPERTY_BECAME_REQUIRED',
              endpoint,
              location: propLoc,
              message: `Request property '${prop}' changed from optional to required.`,
            });
          } else if (direction === 'response' && wasReq && !isReq) {
            record({
              classification: 'breaking',
              code: 'RESPONSE_PROPERTY_BECAME_OPTIONAL',
              endpoint,
              location: propLoc,
              message: `Response property '${prop}' changed from required to optional.`,
            });
          }
          diffSchemas(basePropSchema, targetShape.properties.get(prop), direction, endpoint, propLoc, depth + 1);
        }

        for (const prop of targetShape.properties.keys()) {
          if (baseShape.properties.has(prop)) continue;
          const propLoc = `${loc}.${prop}`;
          const isReq = targetShape.required.has(prop);
          if (direction === 'request' && isReq) {
            record({
              classification: 'breaking',
              code: 'REQUEST_REQUIRED_PROPERTY_ADDED',
              endpoint,
              location: propLoc,
              message: `New required request property '${prop}' added.`,
            });
          } else {
            record({
              classification: 'non_breaking',
              code: direction === 'request' ? 'REQUEST_OPTIONAL_PROPERTY_ADDED' : 'RESPONSE_PROPERTY_ADDED',
              endpoint,
              location: propLoc,
              message: `New ${direction} property '${prop}' added.`,
            });
          }
        }
      }
    }
  }

  const indexOperations = (spec: Record<string, unknown>) => {
    const ops = new Map<string, { pathItem: Record<string, unknown>; op: Record<string, unknown> }>();
    const paths = isRecord(spec.paths) ? spec.paths : {};
    for (const [pathKey, pathItem] of Object.entries(paths)) {
      if (!isRecord(pathItem)) continue;
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (!isRecord(op)) continue;
        ops.set(`${method.toUpperCase()} ${pathKey}`, { pathItem, op });
      }
    }
    return ops;
  };

  const baseOps = indexOperations(baseSpec);
  const targetOps = indexOperations(targetSpec);

  for (const [endpoint, baseEntry] of baseOps) {
    const targetEntry = targetOps.get(endpoint);
    if (!targetEntry) {
      removedEndpoints++;
      record({
        classification: 'breaking',
        code: 'ENDPOINT_REMOVED',
        endpoint,
        message: `Endpoint ${endpoint} was removed.`,
      });
      continue;
    }

    if (baseEntry.op.deprecated !== true && targetEntry.op.deprecated === true) {
      record({
        classification: 'non_breaking',
        code: 'ENDPOINT_DEPRECATED',
        endpoint,
        message: `Endpoint ${endpoint} was marked deprecated.`,
      });
    }

    // Parameters
    const baseParams = mergeOperationParameters(baseEntry.pathItem, baseEntry.op);
    const targetParams = mergeOperationParameters(targetEntry.pathItem, targetEntry.op);

    for (const [key, baseParam] of baseParams) {
      const targetParam = targetParams.get(key);
      if (!targetParam) {
        record({
          classification: 'breaking',
          code: 'PARAMETER_REMOVED',
          endpoint,
          location: `parameters.${key}`,
          message: `Parameter '${key}' was removed.`,
        });
        continue;
      }
      if (baseParam.required !== true && targetParam.required === true) {
        record({
          classification: 'breaking',
          code: 'PARAMETER_BECAME_REQUIRED',
          endpoint,
          location: `parameters.${key}`,
          message: `Parameter '${key}' became required.`,
        });
      }
      const baseSchema = baseParam.schema ?? (baseSpec.swagger === '2.0' && baseParam.in !== 'body' ? baseParam : undefined);
      const targetSchema = targetParam.schema ?? (targetSpec.swagger === '2.0' && targetParam.in !== 'body' ? targetParam : undefined);
      if (baseSchema !== undefined && targetSchema !== undefined) {
        diffSchemas(baseSchema, targetSchema, 'request', endpoint, `parameters.${key}`, 0);
      } else if (baseSchema !== undefined && targetSchema === undefined) {
        record({
          classification: 'non_breaking',
          code: 'REQUEST_SCHEMA_REMOVED',
          endpoint,
          location: `parameters.${key}.schema`,
          message: `Schema for parameter '${key}' was removed.`,
        });
      } else if (baseSchema === undefined && targetSchema !== undefined) {
        record({
          classification: 'breaking',
          code: 'REQUEST_SCHEMA_ADDED',
          endpoint,
          location: `parameters.${key}.schema`,
          message: `Schema for parameter '${key}' was added.`,
        });
      }
    }
    for (const [key, targetParam] of targetParams) {
      if (baseParams.has(key)) continue;
      if (targetParam.required === true) {
        record({
          classification: 'breaking',
          code: 'REQUIRED_PARAMETER_ADDED',
          endpoint,
          location: `parameters.${key}`,
          message: `New required parameter '${key}' was added.`,
        });
      } else {
        record({
          classification: 'non_breaking',
          code: 'OPTIONAL_PARAMETER_ADDED',
          endpoint,
          location: `parameters.${key}`,
          message: `New optional parameter '${key}' was added.`,
        });
      }
    }

    // RequestBody
    const baseReq = isRecord(baseEntry.op.requestBody) ? baseEntry.op.requestBody : undefined;
    const targetReq = isRecord(targetEntry.op.requestBody) ? targetEntry.op.requestBody : undefined;
    if (baseReq?.required !== true && targetReq?.required === true) {
      record({
        classification: 'breaking',
        code: 'REQUEST_BODY_BECAME_REQUIRED',
        endpoint,
        location: 'requestBody',
        message: 'Request body became required.',
      });
    }
    const baseReqContent = isRecord(baseReq?.content) ? baseReq.content : {};
    const targetReqContent = isRecord(targetReq?.content) ? targetReq.content : {};
    for (const [mediaType, baseMedia] of Object.entries(baseReqContent)) {
      const targetMedia = targetReqContent[mediaType];
      if (!isRecord(targetMedia)) {
        record({
          classification: 'breaking',
          code: 'REQUEST_MEDIA_TYPE_REMOVED',
          endpoint,
          location: `requestBody.${mediaType}`,
          message: `Request media type '${mediaType}' was removed.`,
        });
        continue;
      }
      const baseMediaSchema = isRecord(baseMedia) ? baseMedia.schema : undefined;
      const targetMediaSchema = targetMedia.schema;
      if (baseMediaSchema !== undefined && targetMediaSchema !== undefined) {
        diffSchemas(baseMediaSchema, targetMediaSchema, 'request', endpoint, `requestBody.${mediaType}`, 0);
      } else if (baseMediaSchema !== undefined && targetMediaSchema === undefined) {
        record({
          classification: 'non_breaking',
          code: 'REQUEST_SCHEMA_REMOVED',
          endpoint,
          location: `requestBody.${mediaType}.schema`,
          message: `Request schema for media type '${mediaType}' was removed.`,
        });
      } else if (baseMediaSchema === undefined && targetMediaSchema !== undefined) {
        record({
          classification: 'breaking',
          code: 'REQUEST_SCHEMA_ADDED',
          endpoint,
          location: `requestBody.${mediaType}.schema`,
          message: `Request schema for media type '${mediaType}' was added.`,
        });
      }
    }
    for (const mediaType of Object.keys(targetReqContent)) {
      if (!Object.hasOwn(baseReqContent, mediaType)) {
        record({
          classification: 'non_breaking',
          code: 'REQUEST_MEDIA_TYPE_ADDED',
          endpoint,
          location: `requestBody.${mediaType}`,
          message: `Request media type '${mediaType}' was added.`,
        });
      }
    }

    // Responses
    const baseResps = isRecord(baseEntry.op.responses) ? baseEntry.op.responses : {};
    const targetResps = isRecord(targetEntry.op.responses) ? targetEntry.op.responses : {};
    for (const [status, baseResp] of Object.entries(baseResps)) {
      const targetResp = targetResps[status];
      if (!isRecord(targetResp)) {
        record({
          classification: 'breaking',
          code: 'RESPONSE_STATUS_REMOVED',
          endpoint,
          location: `responses.${status}`,
          message: `Response status '${status}' was removed.`,
        });
        continue;
      }
      const baseContent = isRecord(baseResp) && isRecord(baseResp.content) ? baseResp.content : {};
      const targetContent = isRecord(targetResp.content) ? targetResp.content : {};
      const baseMediaKeys = Object.keys(baseContent);
      const targetMediaKeys = Object.keys(targetContent);
      if (baseMediaKeys.length === 0 && targetMediaKeys.length === 0) {
        const baseRespSchema = isRecord(baseResp) ? baseResp.schema : undefined;
        const targetRespSchema = targetResp.schema;
        if (baseRespSchema !== undefined && targetRespSchema !== undefined) {
          diffSchemas(baseRespSchema, targetRespSchema, 'response', endpoint, `responses.${status}.schema`, 0);
        } else if (baseRespSchema !== undefined && targetRespSchema === undefined) {
          record({
            classification: 'breaking',
            code: 'RESPONSE_SCHEMA_REMOVED',
            endpoint,
            location: `responses.${status}.schema`,
            message: `Response schema for status '${status}' was removed.`,
          });
        } else if (baseRespSchema === undefined && targetRespSchema !== undefined) {
          record({
            classification: 'non_breaking',
            code: 'RESPONSE_SCHEMA_ADDED',
            endpoint,
            location: `responses.${status}.schema`,
            message: `Response schema for status '${status}' was added.`,
          });
        }
      } else {
        for (const [mediaType, baseMedia] of Object.entries(baseContent)) {
          const targetMedia = targetContent[mediaType];
          if (!isRecord(targetMedia)) {
            record({
              classification: 'breaking',
              code: 'RESPONSE_MEDIA_TYPE_REMOVED',
              endpoint,
              location: `responses.${status}.${mediaType}`,
              message: `Response media type '${mediaType}' for status '${status}' was removed.`,
            });
            continue;
          }
          const baseMediaSchema = isRecord(baseMedia) ? baseMedia.schema : undefined;
          const targetMediaSchema = targetMedia.schema;
          if (baseMediaSchema !== undefined && targetMediaSchema !== undefined) {
            diffSchemas(baseMediaSchema, targetMediaSchema, 'response', endpoint, `responses.${status}.${mediaType}`, 0);
          } else if (baseMediaSchema !== undefined && targetMediaSchema === undefined) {
            record({
              classification: 'breaking',
              code: 'RESPONSE_SCHEMA_REMOVED',
              endpoint,
              location: `responses.${status}.${mediaType}.schema`,
              message: `Response schema for status '${status}' media type '${mediaType}' was removed.`,
            });
          } else if (baseMediaSchema === undefined && targetMediaSchema !== undefined) {
            record({
              classification: 'non_breaking',
              code: 'RESPONSE_SCHEMA_ADDED',
              endpoint,
              location: `responses.${status}.${mediaType}.schema`,
              message: `Response schema for status '${status}' media type '${mediaType}' was added.`,
            });
          }
        }
        for (const mediaType of Object.keys(targetContent)) {
          if (!Object.hasOwn(baseContent, mediaType)) {
            record({
              classification: 'non_breaking',
              code: 'RESPONSE_MEDIA_TYPE_ADDED',
              endpoint,
              location: `responses.${status}.${mediaType}`,
              message: `Response media type '${mediaType}' for status '${status}' was added.`,
            });
          }
        }
      }
    }
    for (const status of Object.keys(targetResps)) {
      if (!Object.hasOwn(baseResps, status)) {
        record({
          classification: 'non_breaking',
          code: 'RESPONSE_STATUS_ADDED',
          endpoint,
          location: `responses.${status}`,
          message: `Response status '${status}' was added.`,
        });
      }
    }
  }

  for (const endpoint of targetOps.keys()) {
    if (!baseOps.has(endpoint)) {
      addedEndpoints++;
      record({
        classification: 'non_breaking',
        code: 'ENDPOINT_ADDED',
        endpoint,
        message: `Endpoint ${endpoint} was added.`,
      });
    }
  }

  return {
    ...(labels?.base ? { baseSpec: labels.base } : {}),
    ...(labels?.target ? { targetSpec: labels.target } : {}),
    hasBreakingChanges: totalBreaking > 0,
    summary: {
      breakingCount: totalBreaking,
      nonBreakingCount: totalNonBreaking,
      addedEndpoints,
      removedEndpoints,
      totalChanges: totalBreaking + totalNonBreaking,
      truncated,
    },
    breaking,
    nonBreaking,
  };
}
