/**
 * Локальное хранилище истории исследований, источников и событий на встроенном node:sqlite.
 * Не требует внешней инфраструктуры (Docker / PostgreSQL / Redis).
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactObject, redactSecrets } from "../security/log-redactor.ts";
import type {
  AgentRole,
  BudgetConfig,
  RegisteredSource,
  ResearchMode,
  ResearchRun,
  RunEvent,
  RunMetrics,
  RunStatus,
} from "../shared/types.ts";

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        stop_reason TEXT,
        model_name TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        llm_calls INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        search_calls INTEGER NOT NULL DEFAULT 0,
        extract_calls INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        token_usage_available INTEGER NOT NULL DEFAULT 0,
        report_markdown TEXT,
        budget_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        requested_url TEXT NOT NULL,
        final_url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        title TEXT NOT NULL,
        published_date TEXT,
        char_count INTEGER NOT NULL,
        excerpt TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        UNIQUE(run_id, source_key)
      );

      CREATE INDEX IF NOT EXISTS idx_run_sources_run_id ON run_sources(run_id);

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        role TEXT NOT NULL,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        payload_json TEXT,
        UNIQUE(run_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events(run_id, seq);
    `);
  }

  createRun(input: {
    id: string;
    question: string;
    mode: ResearchMode;
    modelName: string;
    providerName: string;
    budget: BudgetConfig;
    startedAt?: string;
  }): ResearchRun {
    const startedAt = input.startedAt ?? new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO runs (
        id, question, mode, status, model_name, provider_name, started_at, budget_json
      ) VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?)
    `);

    stmt.run(
      input.id,
      input.question,
      input.mode,
      input.modelName,
      input.providerName,
      startedAt,
      JSON.stringify(input.budget)
    );

    const created = this.getRun(input.id);
    if (!created) {
      throw new Error(`Не удалось прочитать созданный запуск ${input.id}`);
    }
    return created;
  }

  updateRunProgress(runId: string, metricsPatch: Partial<RunMetrics>): void {
    const current = this.getRun(runId);
    if (!current) return;

    const merged: RunMetrics = { ...current.metrics, ...metricsPatch };
    const stmt = this.db.prepare(`
      UPDATE runs SET
        llm_calls = ?,
        tool_calls = ?,
        search_calls = ?,
        extract_calls = ?,
        error_count = ?,
        retry_count = ?,
        input_tokens = ?,
        output_tokens = ?,
        total_tokens = ?,
        token_usage_available = ?
      WHERE id = ?
    `);

    stmt.run(
      merged.llmCalls,
      merged.toolCalls,
      merged.searchCalls,
      merged.extractCalls,
      merged.errorCount,
      merged.retryCount,
      merged.inputTokens,
      merged.outputTokens,
      merged.totalTokens,
      merged.tokenUsageAvailable ? 1 : 0,
      runId
    );
  }

  completeRun(
    runId: string,
    input: {
      status: RunStatus;
      stopReason: string | null;
      reportMarkdown: string | null;
      finishedAt?: string;
      durationMs: number;
      metrics: RunMetrics;
      modelName?: string;
      providerName?: string;
    }
  ): void {
    const finishedAt = input.finishedAt ?? new Date().toISOString();
    const safeReason = input.stopReason ? redactSecrets(input.stopReason) : null;
    const safeReport = input.reportMarkdown
      ? redactSecrets(input.reportMarkdown)
      : null;

    const stmt = this.db.prepare(`
      UPDATE runs SET
        status = ?,
        stop_reason = ?,
        model_name = COALESCE(?, model_name),
        provider_name = COALESCE(?, provider_name),
        finished_at = ?,
        duration_ms = ?,
        llm_calls = ?,
        tool_calls = ?,
        search_calls = ?,
        extract_calls = ?,
        error_count = ?,
        retry_count = ?,
        input_tokens = ?,
        output_tokens = ?,
        total_tokens = ?,
        token_usage_available = ?,
        report_markdown = ?
      WHERE id = ?
    `);

    stmt.run(
      input.status,
      safeReason,
      input.modelName ?? null,
      input.providerName ?? null,
      finishedAt,
      input.durationMs,
      input.metrics.llmCalls,
      input.metrics.toolCalls,
      input.metrics.searchCalls,
      input.metrics.extractCalls,
      input.metrics.errorCount,
      input.metrics.retryCount,
      input.metrics.inputTokens,
      input.metrics.outputTokens,
      input.metrics.totalTokens,
      input.metrics.tokenUsageAvailable ? 1 : 0,
      safeReport,
      runId
    );
  }

  addSource(runId: string, source: RegisteredSource): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO run_sources (
        run_id, source_key, requested_url, final_url, normalized_url,
        title, published_date, char_count, excerpt, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      runId,
      source.sourceKey,
      source.requestedUrl,
      source.finalUrl,
      source.normalizedUrl,
      source.title,
      source.publishedDate,
      source.charCount,
      redactSecrets(source.excerpt),
      source.fetchedAt
    );
  }

  appendEvent(
    event: Omit<RunEvent, "seq" | "timestamp"> & { timestamp?: string }
  ): RunEvent {
    const nextSeqRow = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM run_events WHERE run_id = ?`
      )
      .get(event.runId) as { next_seq: number };

    const seq = Number(nextSeqRow.next_seq);
    const timestamp = event.timestamp ?? new Date().toISOString();
    const safeMessage = redactSecrets(event.message);
    const safePayload = event.payload ? redactObject(event.payload) : null;

    const result = this.db
      .prepare(
        `
        INSERT INTO run_events (
          run_id, seq, timestamp, role, event_type, message, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        event.runId,
        seq,
        timestamp,
        event.role,
        event.eventType,
        safeMessage,
        safePayload ? JSON.stringify(safePayload) : null
      );

    return {
      id: Number(result.lastInsertRowid),
      runId: event.runId,
      seq,
      timestamp,
      role: event.role,
      eventType: event.eventType,
      message: safeMessage,
      payload: safePayload,
    };
  }

  private mapRunRow(row: Record<string, unknown>): ResearchRun {
    return {
      id: String(row.id),
      question: String(row.question),
      mode: row.mode as ResearchMode,
      status: row.status as RunStatus,
      stopReason: row.stop_reason !== null ? String(row.stop_reason) : null,
      modelName: String(row.model_name),
      providerName: String(row.provider_name),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at !== null ? String(row.finished_at) : null,
      durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
      metrics: {
        llmCalls: Number(row.llm_calls),
        toolCalls: Number(row.tool_calls),
        searchCalls: Number(row.search_calls),
        extractCalls: Number(row.extract_calls),
        errorCount: Number(row.error_count),
        retryCount: Number(row.retry_count),
        inputTokens: row.input_tokens !== null ? Number(row.input_tokens) : null,
        outputTokens:
          row.output_tokens !== null ? Number(row.output_tokens) : null,
        totalTokens: row.total_tokens !== null ? Number(row.total_tokens) : null,
        tokenUsageAvailable: Number(row.token_usage_available) === 1,
      },
      reportMarkdown:
        row.report_markdown !== null ? String(row.report_markdown) : null,
      budget: JSON.parse(String(row.budget_json)) as BudgetConfig,
    };
  }

  getRun(runId: string): ResearchRun | null {
    const row = this.db
      .prepare(`SELECT * FROM runs WHERE id = ?`)
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  listRuns(limit = 50): ResearchRun[] {
    const rows = this.db
      .prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRunRow(r));
  }

  getRunSources(runId: string): RegisteredSource[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM run_sources WHERE run_id = ? ORDER BY id ASC`
      )
      .all(runId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      sourceKey: String(r.source_key),
      requestedUrl: String(r.requested_url),
      finalUrl: String(r.final_url),
      normalizedUrl: String(r.normalized_url),
      title: String(r.title),
      publishedDate:
        r.published_date !== null ? String(r.published_date) : null,
      charCount: Number(r.char_count),
      excerpt: String(r.excerpt),
      fetchedAt: String(r.fetched_at),
    }));
  }

  getRunEvents(runId: string): RunEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC`)
      .all(runId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      runId: String(r.run_id),
      seq: Number(r.seq),
      timestamp: String(r.timestamp),
      role: r.role as AgentRole,
      eventType: String(r.event_type),
      message: String(r.message),
      payload:
        r.payload_json !== null
          ? (JSON.parse(String(r.payload_json)) as Record<string, unknown>)
          : null,
    }));
  }

  close(): void {
    this.db.close();
  }
}
