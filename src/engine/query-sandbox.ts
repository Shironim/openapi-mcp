import { parse, type Node } from 'acorn';
import {
  newQuickJSWASMModuleFromVariant,
  Scope,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import { MAX_RESULT_BYTES } from './budget.js';
import { createExampleHelpers } from './example-generator.js';
import { serializeSpec } from './spec-loader.js';

export const DEFAULT_SANDBOX_TIMEOUT_MS = 150;
export const MAX_QUERY_CODE_LENGTH = 16 * 1024;

const BOOTSTRAP_TIMEOUT_MS = 2_000;
const GUEST_MEMORY_BYTES = 64 * 1024 * 1024;
const GUEST_STACK_BYTES = 512 * 1024;

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;

function getQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!quickJsModulePromise) {
    quickJsModulePromise = newQuickJSWASMModuleFromVariant(
      import('@jitl/quickjs-singlefile-cjs-release-sync')
    ).catch((err) => {
      quickJsModulePromise = undefined;
      throw err;
    });
  }
  return quickJsModulePromise;
}

export interface SandboxSpecMeta {
  specPath: string;
  rootDir: string;
  title: string;
  version: string;
  openapiVersion: string;
}

export interface SandboxMetadata {
  sourceLocations?: Readonly<Record<string, unknown>>;
  schemaUsages?: Readonly<Record<string, unknown>>;
  specMeta?: SandboxSpecMeta;
}

export interface SandboxQueryOptions {
  timeoutMs?: number;
  metadata?: SandboxMetadata;
}

const GUEST_HELPERS_SOURCE = `
  const __ex = (${createExampleHelpers.toString()})();
  const isRec = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const hasOwn = (obj, k) => obj != null && Object.hasOwn(obj, k);
  const getOp = (method, path) =>
    __ex.getMergedOperation(globalThis.spec, method, path, __meta?.sourceLocations);
  const exampleHelper = (first, second, third) => {
    if (typeof first === "string" && typeof second === "string") {
      return __ex.generateOperationExamples(
        globalThis.spec,
        first,
        second,
        third !== undefined ? String(third) : undefined
      );
    }
    return __ex.generateSchemaExample(first, isRec(second) ? second : {});
  };
  const schemaRefsHelper = (name) => {
    const usages = __meta?.schemaUsages ?? {};
    if (name === undefined) return usages;
    const k = String(name);
    return hasOwn(usages, k) ? usages[k] : [];
  };
  const metaHelper = () => __meta?.specMeta ?? null;
  Object.defineProperty(globalThis, "helpers", {
    value: Object.freeze({
      op: Object.freeze(getOp),
      example: Object.freeze(exampleHelper),
      schemaRefs: Object.freeze(schemaRefsHelper),
      meta: Object.freeze(metaHelper),
    }),
    enumerable: true,
  });
`;

export interface SandboxQueryResult {
  value: unknown;
  durationMs: number;
}

const hostIdentifiers = new Set([
  'process', 'Bun', 'require', 'fetch', 'XMLHttpRequest', 'WebSocket',
  'Worker', 'SharedArrayBuffer', 'Atomics', 'eval', 'Function', 'fs', 'net',
  'child_process', 'dgram', 'dns', 'tls', 'cluster', 'v8', 'vm', '__dirname', '__filename',
]);
const metaProperties = new Set(['constructor', '__proto__', 'prototype']);

interface AstNode extends Node {
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === 'object' && 'type' in value;
}

function prepareQuery(code: string): string {
  if (!code.trim() || code.length > MAX_QUERY_CODE_LENGTH) {
    throw new Error(`SANDBOX_SYNTAX_ERROR: Query code must contain 1 to ${MAX_QUERY_CODE_LENGTH} characters.`);
  }

  // Parse exactly the source the guest will execute. An expression is tried first
  // so object literals, arrow functions and optional chaining work without a return.
  for (const body of [false, true]) {
    const source = body ? `"use strict";\n(() => {\n${code}\n})` : `"use strict";\n(\n${code}\n)`;
    let program;
    try {
      program = parse(source, { ecmaVersion: 'latest' });
    } catch {
      continue;
    }
    const statement = program.body[1];
    if (program.body.length !== 2 || statement?.type !== 'ExpressionStatement' ||
        (body && statement.expression.type !== 'ArrowFunctionExpression')) {
      continue;
    }

    // This check provides actionable errors for unsupported APIs. The guest
    // runtime owns isolation and receives no host objects or callbacks.
    const stack: Array<{ node: AstNode; parent?: AstNode; key?: string }> = [
      { node: statement.expression as unknown as AstNode },
    ];
    while (stack.length > 0) {
      const { node, parent, key } = stack.pop()!;
      const staticMember = parent?.type === 'MemberExpression' && key === 'property';
      const globalMember = staticMember && isNode(parent?.object) &&
        parent.object.type === 'Identifier' && parent.object.name === 'globalThis';
      const objectKey = parent?.type === 'Property' && key === 'key' && !parent.computed;
      if (node.type === 'ImportExpression' ||
          (node.type === 'Identifier' && typeof node.name === 'string' && !objectKey &&
            (staticMember && !parent?.computed
              ? metaProperties.has(node.name) || (globalMember && hostIdentifiers.has(node.name))
              : hostIdentifiers.has(node.name))) ||
          (node.type === 'Literal' && staticMember && typeof node.value === 'string' &&
            metaProperties.has(node.value))) {
        throw new Error('SANDBOX_FORBIDDEN_API: Use standard synchronous JavaScript against spec.');
      }
      for (const [childKey, value] of Object.entries(node)) {
        if (isNode(value)) stack.push({ node: value, parent: node, key: childKey });
        if (Array.isArray(value)) {
          for (const child of value) {
            if (isNode(child)) stack.push({ node: child, parent: node, key: childKey });
          }
        }
      }
    }
    return source;
  }

  throw new Error('SANDBOX_SYNTAX_ERROR: Use a JavaScript expression or a statement body with return.');
}

const metaJsonCache = new WeakMap<object, string>();

function serializeMetadata(metadata?: SandboxMetadata): string {
  if (!metadata) return '{}';
  const cached = metaJsonCache.get(metadata);
  if (cached !== undefined) return cached;
  const text = JSON.stringify(metadata);
  metaJsonCache.set(metadata, text);
  return text;
}

export function validateSandboxCode(code: string): void {
  prepareQuery(code);
}

interface PooledSandbox {
  specJson: string;
  metaJson: string;
  runtime: ReturnType<Awaited<ReturnType<typeof getQuickJsModule>>['newRuntime']>;
  context: QuickJSContext;
  serialize: QuickJSHandle;
  specHandle: QuickJSHandle;
  state: {
    deadline: number;
    interrupted: boolean;
  };
}

const MAX_POOLED_SANDBOXES = 2;
const sandboxPool: PooledSandbox[] = [];

function disposePooledSandbox(entry: PooledSandbox): void {
  try { entry.specHandle.dispose(); } catch { /* already disposed */ }
  try { entry.serialize.dispose(); } catch { /* already disposed */ }
  try { entry.context.dispose(); } catch { /* already disposed */ }
  try { entry.runtime.dispose(); } catch { /* already disposed */ }
}

/** Runs and serializes the query within a bounded, frozen guest runtime pooled by spec snapshot. */
export async function evaluateSandboxQuery(
  spec: unknown,
  code: string,
  options: SandboxQueryOptions = {}
): Promise<{ text: string | undefined; durationMs: number }> {
  const source = prepareQuery(code);
  const specJson = serializeSpec(spec);
  const metaJson = serializeMetadata(options.metadata);
  const QuickJS = await getQuickJsModule();

  const configuredTimeout = options.timeoutMs;
  const timeoutMs = configuredTimeout !== undefined && Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_SANDBOX_TIMEOUT_MS;

  const poolIdx = sandboxPool.findIndex((p) => p.specJson === specJson && p.metaJson === metaJson);
  let pooled: PooledSandbox | undefined;
  let reuseHit = false;
  if (poolIdx >= 0) {
    pooled = sandboxPool.splice(poolIdx, 1)[0];
    reuseHit = true;
  }

  if (!pooled) {
    const state = {
      deadline: performance.now() + Math.max(BOOTSTRAP_TIMEOUT_MS, timeoutMs),
      interrupted: false,
    };
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(GUEST_MEMORY_BYTES);
    runtime.setMaxStackSize(GUEST_STACK_BYTES);
    runtime.setInterruptHandler(() => {
      state.interrupted ||= performance.now() >= state.deadline;
      return state.interrupted;
    });
    const context = runtime.newContext();
    try {
      const bootstrapRes = context.evalCode(`
        "use strict";
        (specJson, metaJson) => {
          const stringify = JSON.stringify;
          const parse = JSON.parse;
          const freeze = (value) => {
            if (value !== null && typeof value === "object") {
              for (const child of Object.values(value)) freeze(child);
              Object.freeze(value);
            }
            return value;
          };
          const __meta = freeze(parse(metaJson));
          Object.defineProperty(globalThis, "spec", {
            value: freeze(parse(specJson)), enumerable: true
          });
          ${GUEST_HELPERS_SOURCE}
          Object.freeze(Object.prototype);
          Object.freeze(Array.prototype);
          Object.freeze(Function.prototype);
          Object.freeze(String.prototype);
          Object.freeze(Number.prototype);
          Object.freeze(Boolean.prototype);
          Object.freeze(RegExp.prototype);
          Object.freeze(Map.prototype);
          Object.freeze(Set.prototype);
          Object.freeze(Date.prototype);
          Object.freeze(JSON);
          Object.freeze(globalThis);
          return (value) => {
            if (value != null && typeof value.then === "function") return false;
            const text = stringify(value);
            return text?.length > ${MAX_RESULT_BYTES} ? 0 : text;
          };
        }
      `);
      if (bootstrapRes.error) {
        bootstrapRes.error.dispose();
        if (state.interrupted) throw new Error('SANDBOX_LIMIT: Spec bootstrap exceeded time limit.');
        throw new Error('SANDBOX_LIMIT: Guest evaluation failed. Check the query, JSON output, and resource limits.');
      }
      const bootstrap = bootstrapRes.value;
      const specJsonHandle = context.newString(specJson);
      const metaJsonHandle = context.newString(metaJson);
      let serializeRes: ReturnType<QuickJSContext['callFunction']>;
      try {
        serializeRes = context.callFunction(bootstrap, context.undefined, specJsonHandle, metaJsonHandle);
      } finally {
        specJsonHandle.dispose();
        metaJsonHandle.dispose();
        bootstrap.dispose();
      }
      if (serializeRes.error) {
        serializeRes.error.dispose();
        if (state.interrupted) throw new Error('SANDBOX_LIMIT: Spec bootstrap exceeded time limit.');
        throw new Error('SANDBOX_LIMIT: Guest evaluation failed. Check the query, JSON output, and resource limits.');
      }
      const specHandle = context.getProp(context.global, 'spec');
      pooled = { specJson, metaJson, runtime, context, serialize: serializeRes.value, specHandle, state };
    } catch (error) {
      context.dispose();
      runtime.dispose();
      throw error;
    }
  }

  let poison = false;
  const queryStartedAt = performance.now();
  pooled.state.deadline = queryStartedAt + timeoutMs;
  pooled.state.interrupted = false;

  try {
    const { context, serialize, specHandle, state } = pooled;
    return Scope.withScope((scope) => {
      function unwrap(result: ReturnType<QuickJSContext["evalCode"]>, errorCode: string): QuickJSHandle {
        if (result.error) {
          result.error.dispose();
          if (state.interrupted) {
            poison = true;
            throw new Error(`SANDBOX_TIMEOUT: Query exceeded ${timeoutMs}ms. Narrow the query.`);
          }
          throw new Error(`${errorCode}: Guest evaluation failed. Check the query, JSON output, and resource limits.`);
        }
        return scope.manage(result.value);
      }

      let result = unwrap(context.evalCode(source, 'openapi-query.js', { type: 'global' }), 'SANDBOX_RUNTIME_ERROR');
      if (context.typeof(result) === 'function') {
        result = unwrap(context.callFunction(result, context.undefined, specHandle), 'SANDBOX_RUNTIME_ERROR');
      }
      const json = unwrap(context.callFunction(serialize, context.undefined, result), 'SANDBOX_RESULT_ERROR');
      if (performance.now() >= state.deadline) {
        poison = true;
        throw new Error(`SANDBOX_TIMEOUT: Query exceeded ${timeoutMs}ms.`);
      }
      const resultType = context.typeof(json);
      if (resultType === 'boolean') {
        throw new Error('SANDBOX_ASYNC_FORBIDDEN: Return a synchronous JSON value.');
      }
      const text = resultType === 'string' ? context.getString(json) : undefined;
      if (resultType === 'number' || (text !== undefined && Buffer.byteLength(text) > MAX_RESULT_BYTES)) {
        throw new Error(`SANDBOX_LIMIT: Serialized result exceeds ${MAX_RESULT_BYTES} bytes. Narrow the query.`);
      }
      return { text, durationMs: Math.round(performance.now() - queryStartedAt) };
    });
  } catch (error) {
    if (reuseHit && !poison) {
      // Safe to keep frozen context only when query didn't time out.
    }
    throw error;
  } finally {
    if (poison) {
      disposePooledSandbox(pooled);
    } else {
      sandboxPool.push(pooled);
      while (sandboxPool.length > MAX_POOLED_SANDBOXES) {
        const evicted = sandboxPool.shift();
        if (evicted) disposePooledSandbox(evicted);
      }
    }
  }
}

export async function runSandboxQuery(
  spec: unknown,
  code: string,
  options: SandboxQueryOptions = {}
): Promise<SandboxQueryResult> {
  const { text, durationMs } = await evaluateSandboxQuery(spec, code, options);
  return { value: text === undefined ? undefined : JSON.parse(text), durationMs };
}
