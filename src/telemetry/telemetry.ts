import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export interface OpenApiToolCallEvent {
  timestamp: string;
  server: 'openapi-mcp';
  event: 'tool_call_completed' | 'tool_call_failed';
  tool: string;
  action?: string;
  trace_id?: string;
  duration_ms: number;
  status: 'success' | 'error';
  workspace_name: string;
  workspace_id: string;
  spec_path?: string;
  metrics: {
    bytes_out: number;
    lines_out: number;
    estimated_tokens: number;
    response_bytes: number;
    source_bytes?: number;
  };
  bloat_alert: boolean;
  empty_result?: boolean;
  domain?: Record<string, unknown>;
  error?: {
    code?: string;
    message: string;
  };
}

export interface OpenApiToolMetricSummary {
  calls: number;
  errors: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  totalBytesOut: number;
}

export interface OpenApiObservabilitySummary {
  logPath: string;
  totalCalls: number;
  successCount: number;
  errorCount: number;
  errorRatePercent: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  slowCallsCount: number;
  totalBytesOut: number;
  totalSourceBytes: number;
  contextSavingsPercent: number | null;
  bloatAlertsCount: number;
  emptyResultsCount: number;
  toolBreakdown: Record<string, OpenApiToolMetricSummary>;
  recentErrors: Array<{
    timestamp: string;
    tool: string;
    code?: string;
    message: string;
  }>;
}

export function computeOpenApiWorkspaceIdentity(workspaceRoot: string = process.cwd()): {
  workspace_name: string;
  workspace_id: string;
} {
  let canonical = resolve(workspaceRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Fallback to resolved path when transient.
  }
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return {
    workspace_name: (basename(canonical) || 'workspace').slice(0, 64),
    workspace_id: digest,
  };
}

export function resolveOpenApiLogPath(workspaceRoot: string = process.cwd()): string {
  const envPath = process.env.OPENAPI_MCP_LOG_PATH?.trim();
  if (envPath) return envPath;
  const localDir = join(workspaceRoot, '.openapi-mcp');
  if (existsSync(localDir)) {
    return join(localDir, 'openapi.log');
  }
  return join(homedir(), '.openapi-mcp', 'openapi.log');
}

function calcPercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? 0;
}

function extractErrorCode(text: string): string | undefined {
  const match = text.match(/^([A-Z][A-Z0-9_]{2,48}):/);
  return match?.[1];
}

function redactSecrets(message: string): string {
  return message
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+@/gi, '$1[REDACTED]@')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]');
}

export class OpenApiTelemetry {
  public static readonly MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024;
  public static readonly MAX_EVENT_BYTES = 4096;
  public static readonly SLOW_EXECUTION_THRESHOLD_MS = 250;
  public static readonly BLOAT_BYTE_THRESHOLD = 16 * 1024;

  public static recordToolResponse(
    meta: {
      tool: string;
      action?: string;
      traceId?: string;
      durationMs: number;
      workspaceRoot: string;
      specPath?: string;
      sourceBytes?: number;
      errorCode?: string;
      errorMessage?: string;
    },
    response: { isError?: boolean; content?: Array<{ type?: string; text?: unknown }> }
  ): void {
    try {
      const texts = (response.content ?? [])
        .map((c) => (typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean);
      const combinedText = texts.join('\n');
      const bytesOut = Buffer.byteLength(combinedText, 'utf8');
      const linesOut = combinedText ? combinedText.split('\n').length : 0;
      const responseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
      const bloatAlert = bytesOut >= this.BLOAT_BYTE_THRESHOLD;
      const isError = Boolean(response.isError);
      const isEmpty = !isError && (combinedText.trim() === '' || combinedText.trim() === 'null' || combinedText.trim() === '[]') ? true : undefined;
      const identity = computeOpenApiWorkspaceIdentity(meta.workspaceRoot);
      const derivedErrorCode = isError
        ? meta.errorCode ?? extractErrorCode(combinedText.trim()) ?? 'TOOL_ERROR'
        : undefined;
      const safeErrorMsg = isError
        ? redactSecrets((meta.errorMessage ?? combinedText.trim().split('\n')[0] ?? 'Tool failed')).slice(0, 256)
        : undefined;

      const sc = (response as { structuredContent?: Record<string, unknown> }).structuredContent;
      const scSummary = sc?.summary && typeof sc.summary === 'object' ? (sc.summary as Record<string, unknown>) : undefined;
      const domainSignals: Record<string, unknown> = {};
      if (typeof scSummary?.breakingCount === 'number') domainSignals.breaking_count = scSummary.breakingCount;
      if (typeof scSummary?.endpointsMissingErrorContractsCount === 'number') {
        domainSignals.missing_error_contracts = scSummary.endpointsMissingErrorContractsCount;
      } else if (typeof scSummary?.endpointsMissingErrorContracts === 'number') {
        domainSignals.missing_error_contracts = scSummary.endpointsMissingErrorContracts;
      } else if (Array.isArray(scSummary?.endpointsMissingErrorContracts)) {
        domainSignals.missing_error_contracts = scSummary.endpointsMissingErrorContracts.length;
      }
      if (sc?.truncatedByBudget === true) domainSignals.truncated_by_budget = true;

      const payload: OpenApiToolCallEvent = {
        timestamp: new Date().toISOString(),
        server: 'openapi-mcp',
        event: isError ? 'tool_call_failed' : 'tool_call_completed',
        tool: meta.tool.slice(0, 64),
        ...(meta.action ? { action: meta.action.slice(0, 64) } : {}),
        ...(meta.traceId ? { trace_id: meta.traceId.slice(0, 128) } : {}),
        duration_ms: Math.max(0, Math.round(meta.durationMs)),
        status: isError ? 'error' : 'success',
        workspace_name: identity.workspace_name,
        workspace_id: identity.workspace_id,
        ...(meta.specPath ? { spec_path: meta.specPath.slice(0, 120) } : {}),
        metrics: {
          bytes_out: bytesOut,
          lines_out: linesOut,
          estimated_tokens: Math.round(bytesOut / 4),
          response_bytes: responseBytes,
          ...(typeof meta.sourceBytes === 'number' && meta.sourceBytes > 0 ? { source_bytes: meta.sourceBytes } : {}),
        },
        bloat_alert: bloatAlert,
        ...(isEmpty ? { empty_result: true } : {}),
        ...(Object.keys(domainSignals).length > 0 ? { domain: domainSignals } : {}),
        ...(isError
          ? {
              error: {
                ...(derivedErrorCode ? { code: derivedErrorCode.slice(0, 64) } : {}),
                message: safeErrorMsg ?? 'Tool failed',
              },
            }
          : {}),
      };

      let line = JSON.stringify(payload);
      if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) {
        if (payload.error) payload.error.message = payload.error.message.slice(0, 96);
        line = JSON.stringify(payload);
      }
      if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) return;

      if (payload.status === 'error') {
        process.stderr.write(`[openapi-telemetry ERROR] ${line}\n`);
      } else if (payload.bloat_alert) {
        process.stderr.write(`[openapi-telemetry BLOAT_WARN] ${line}\n`);
      } else if (payload.duration_ms >= this.SLOW_EXECUTION_THRESHOLD_MS) {
        process.stderr.write(`[openapi-telemetry SLOW_WARN] ${line}\n`);
      }

      const logPath = resolveOpenApiLogPath(meta.workspaceRoot);
      const logDir = dirname(logPath);
      if (!existsSync(logDir)) {
        mkdirSync(logDir, { recursive: true, mode: 0o700 });
      }
      try {
        const st = statSync(logPath);
        if (st.size + Buffer.byteLength(line, 'utf8') + 1 > this.MAX_LOG_SIZE_BYTES) {
          renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // File does not exist yet or rotated concurrently; fall through to append.
      }
      appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Telemetry failures must never impact MCP responses.
    }
  }

  public static getSummary(options: {
    workspaceRoot?: string;
    filterWorkspace?: string;
    days?: number;
    limit?: number;
  } = {}): OpenApiObservabilitySummary {
    const workspaceRoot = options.workspaceRoot ?? process.cwd();
    const logPath = resolveOpenApiLogPath(workspaceRoot);
    const limit = options.limit ?? 500;
    const cutoffMs = typeof options.days === 'number' && options.days > 0
      ? Date.now() - options.days * 24 * 60 * 60 * 1000
      : null;
    const targetWorkspaceId = options.filterWorkspace
      ? computeOpenApiWorkspaceIdentity(options.filterWorkspace).workspace_id
      : undefined;

    const emptySummary: OpenApiObservabilitySummary = {
      logPath,
      totalCalls: 0,
      successCount: 0,
      errorCount: 0,
      errorRatePercent: 0,
      avgDurationMs: 0,
      p50DurationMs: 0,
      p95DurationMs: 0,
      slowCallsCount: 0,
      totalBytesOut: 0,
      totalSourceBytes: 0,
      contextSavingsPercent: null,
      bloatAlertsCount: 0,
      emptyResultsCount: 0,
      toolBreakdown: {},
      recentErrors: [],
    };

    const rawLines: string[] = [];
    for (const candidate of [`${logPath}.1`, logPath]) {
      if (!existsSync(candidate)) continue;
      try {
        const lines = readFileSync(candidate, 'utf8').split('\n').filter((l) => l.trim().length > 0);
        rawLines.push(...lines);
      } catch {
        // Ignore unreadable backup slices.
      }
    }
    if (rawLines.length === 0) return emptySummary;

    const filteredEvents: OpenApiToolCallEvent[] = [];
    for (const line of rawLines) {
      try {
        const parsed = JSON.parse(line) as OpenApiToolCallEvent;
        if (parsed.event !== 'tool_call_completed' && parsed.event !== 'tool_call_failed') continue;
        if (cutoffMs !== null && parsed.timestamp) {
          const ms = Date.parse(parsed.timestamp);
          if (Number.isFinite(ms) && ms < cutoffMs) continue;
        }
        if (targetWorkspaceId && parsed.workspace_id !== targetWorkspaceId) continue;
        filteredEvents.push(parsed);
      } catch {
        // Ignore malformed lines.
      }
    }

    const events = filteredEvents.slice(-limit);
    if (events.length === 0) return emptySummary;

    let successCount = 0;
    let errorCount = 0;
    let slowCallsCount = 0;
    let totalBytesOut = 0;
    let totalSourceBytes = 0;
    let sourceOutputBytes = 0;
    let bloatAlertsCount = 0;
    let emptyResultsCount = 0;
    const durations: number[] = [];
    const recentErrors: OpenApiObservabilitySummary['recentErrors'] = [];
    const toolMap: Record<string, { calls: number; errors: number; durations: number[]; bytesOut: number }> = Object.create(null);

    for (const ev of events) {
      const toolName = ev.tool || 'unknown';
      if (!toolMap[toolName]) {
        toolMap[toolName] = { calls: 0, errors: 0, durations: [], bytesOut: 0 };
      }
      toolMap[toolName].calls++;
      toolMap[toolName].durations.push(ev.duration_ms || 0);
      durations.push(ev.duration_ms || 0);
      const bytes = ev.metrics?.bytes_out ?? 0;
      totalBytesOut += bytes;
      toolMap[toolName].bytesOut += bytes;
      if (typeof ev.metrics?.source_bytes === 'number' && ev.metrics.source_bytes > 0) {
        totalSourceBytes += ev.metrics.source_bytes;
        sourceOutputBytes += bytes;
      }
      if (ev.duration_ms >= this.SLOW_EXECUTION_THRESHOLD_MS) slowCallsCount++;
      if (ev.bloat_alert) bloatAlertsCount++;
      if (ev.empty_result) emptyResultsCount++;

      if (ev.status === 'error') {
        errorCount++;
        toolMap[toolName].errors++;
        recentErrors.push({
          timestamp: ev.timestamp || '',
          tool: toolName,
          ...(ev.error?.code ? { code: ev.error.code } : {}),
          message: ev.error?.message || 'Unknown error',
        });
      } else {
        successCount++;
      }
    }

    const toolBreakdown: Record<string, OpenApiToolMetricSummary> = {};
    for (const [tool, st] of Object.entries(toolMap)) {
      toolBreakdown[tool] = {
        calls: st.calls,
        errors: st.errors,
        avgDurationMs: st.durations.length
          ? Math.round(st.durations.reduce((a, b) => a + b, 0) / st.durations.length)
          : 0,
        p50DurationMs: calcPercentile(st.durations, 50),
        p95DurationMs: calcPercentile(st.durations, 95),
        totalBytesOut: st.bytesOut,
      };
    }

    const contextSavingsPercent = totalSourceBytes > 0
      ? Math.round(((totalSourceBytes - sourceOutputBytes) / totalSourceBytes) * 1000) / 10
      : null;

    return {
      logPath,
      totalCalls: events.length,
      successCount,
      errorCount,
      errorRatePercent: Math.round((errorCount / events.length) * 1000) / 10,
      avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
      p50DurationMs: calcPercentile(durations, 50),
      p95DurationMs: calcPercentile(durations, 95),
      slowCallsCount,
      totalBytesOut,
      totalSourceBytes,
      contextSavingsPercent,
      bloatAlertsCount,
      emptyResultsCount,
      toolBreakdown,
      recentErrors: recentErrors.slice(-10).reverse(),
    };
  }
}

export function formatOpenApiStatsText(summary: OpenApiObservabilitySummary): string {
  const lines: string[] = [
    '# OpenAPI-MCP Observability Telemetry',
    `- Log: ${summary.logPath}`,
    `- Calls: ${summary.totalCalls} (${summary.successCount} succeeded, ${summary.errorCount} failed, ${summary.errorRatePercent}% error rate)`,
    `- Latency (p50 / p95 / avg): ${summary.p50DurationMs}ms / ${summary.p95DurationMs}ms / ${summary.avgDurationMs}ms`,
    `- Slow (>=250ms) / Bloat (>=16KB) / Empty: ${summary.slowCallsCount} slow, ${summary.bloatAlertsCount} bloat, ${summary.emptyResultsCount} empty`,
    `- Payload Streamed: ${(summary.totalBytesOut / 1024).toFixed(1)} KB`,
    ...(summary.contextSavingsPercent !== null
      ? [`- Context Savings (Query vs Raw Spec): ${summary.contextSavingsPercent}% (${(summary.totalSourceBytes / 1024).toFixed(1)} KB raw spec)`]
      : []),
  ];

  const tools = Object.keys(summary.toolBreakdown).sort();
  if (tools.length > 0) {
    lines.push('', 'Per-Tool Breakdown:');
    for (const tool of tools) {
      const t = summary.toolBreakdown[tool]!;
      lines.push(`  - ${tool}: ${t.calls} calls (${t.errors} err), p50/p95 ${t.p50DurationMs}/${t.p95DurationMs}ms, ${(t.totalBytesOut / 1024).toFixed(1)} KB`);
    }
  }

  if (summary.recentErrors.length > 0) {
    lines.push('', 'Recent Errors:');
    for (const err of summary.recentErrors) {
      lines.push(`  - [${err.timestamp}] ${err.tool}${err.code ? ` (${err.code})` : ''}: ${err.message}`);
    }
  }

  return lines.join('\n');
}
