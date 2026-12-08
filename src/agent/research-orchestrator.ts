/**
 * Оркестратор исследовательских запусков поверх каркаса Pi:
 * - поддерживает режимы «Быстрый» (1 роль) и «Трибунал» (Разведчик -> Скептик -> Арбитр);
 * - объединяет все роли под единым RunBudget, единым стоп-краном (FR10) и общим SourceRegistry;
 * - проверяет итоговый 6-раздельный отчёт через validateReportSources (Вариант Б);
 * - записывает полную телеметрию Observability и историю в SQLite + сохраняет .md отчёт.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../security/log-redactor.ts";
import {
  BudgetExceededError,
  RunBudget,
} from "../security/run-budget.ts";
import {
  SourceRegistry,
  validateReportSources,
} from "../security/source-validator.ts";
import type { DnsLookupFn } from "../security/ssrf-guard.ts";
import type {
  AgentRole,
  BudgetConfig,
  ResearchMode,
  ResearchRun,
  RunEvent,
  RunMetrics,
  RunStatus,
} from "../shared/types.ts";
import type { SqliteStore } from "../storage/sqlite-store.ts";
import {
  executeExtractPage,
  type ExtractPageInput,
  type ExtractPageOutput,
} from "../tools/extract-page.ts";
import {
  executeWebSearch,
  type WebSearchInput,
  type WebSearchOutput,
} from "../tools/web-search.ts";
import { createRestrictedPiSession } from "./pi-harness.ts";
import {
  buildFastResearcherPrompt,
  buildJudgePrompt,
  buildPartialReportOnEarlyExit,
  buildScoutPrompt,
  buildSkepticPrompt,
  ensureSixSectionsFormat,
  formatVerifiedRegistryForPrompt,
} from "./prompts.ts";

export interface RoleTurnToolkit {
  search: (input: WebSearchInput) => Promise<WebSearchOutput>;
  extractPage: (input: ExtractPageInput) => Promise<ExtractPageOutput>;
  signal: AbortSignal;
}

export interface RoleDriverInput {
  role: Exclude<AgentRole, "system">;
  systemPrompt: string;
  userPrompt: string;
  enableResearchTools: boolean;
  toolkit: RoleTurnToolkit;
  providerId?: string;
  modelId?: string;
  registerAbortHook: (abortFn: () => void) => void;
  onTextDelta?: (delta: string) => void;
}

export interface RoleDriverResult {
  text: string;
  llmCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokenUsageAvailable: boolean;
  modelName: string;
  providerName: string;
}

export type RoleExecutionDriver = (
  input: RoleDriverInput
) => Promise<RoleDriverResult>;

export interface StartResearchInput {
  runId?: string;
  question: string;
  mode: ResearchMode;
  budget?: Partial<BudgetConfig>;
  providerId?: string;
  modelId?: string;
}

export interface OrchestratorOptions {
  store: SqliteStore;
  reportsDir: string;
  roleDriver?: RoleExecutionDriver;
  tavilyApiKey?: string;
  enableSearchFallback?: boolean;
  dnsLookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  onRunEvent?: (event: RunEvent) => void;
}

interface ActiveRunControl {
  budget: RunBudget;
  abortSession: (() => void) | null;
}

export class ResearchOrchestrator {
  private readonly options: OrchestratorOptions;
  private readonly activeRuns = new Map<string, ActiveRunControl>();

  constructor(options: OrchestratorOptions) {
    this.options = options;
    fs.mkdirSync(this.options.reportsDir, { recursive: true });
  }

  isRunActive(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  stopRun(
    runId: string,
    reason = "Остановлено пользователем"
  ): boolean {
    const control = this.activeRuns.get(runId);
    if (!control) return false;
    control.budget.cancel(reason);
    control.abortSession?.();
    return true;
  }

  private emitEvent(
    runId: string,
    role: AgentRole,
    eventType: string,
    message: string,
    payload?: Record<string, unknown>
  ): RunEvent {
    const saved = this.options.store.appendEvent({
      runId,
      role,
      eventType,
      message,
      payload: payload ?? null,
    });
    this.options.onRunEvent?.(saved);
    return saved;
  }

  private createDefaultPiDriver(
    runId: string,
    budget: RunBudget,
    registry: SourceRegistry,
    counters: {
      errorCount: number;
      retryCount: number;
      budgetLimitHitReason: string | null;
    }
  ): RoleExecutionDriver {
    return async (driverInput) => {
      const handle = await createRestrictedPiSession({
        systemPrompt: driverInput.systemPrompt,
        enableResearchTools: driverInput.enableResearchTools,
        providerId: driverInput.providerId,
        modelId: driverInput.modelId,
        toolsContext: driverInput.enableResearchTools
          ? {
              role: driverInput.role,
              budget,
              registry,
              tavilyApiKey: this.options.tavilyApiKey,
              enableSearchFallback: this.options.enableSearchFallback,
              dnsLookupFn: this.options.dnsLookupFn,
              fetchFn: this.options.fetchFn,
              onSearchResult: (res) => {
                counters.retryCount += res.retryCount;
                if (res.status === "error") {
                  if (res.errorCode === "BUDGET_EXCEEDED" && !budget.isCancelled()) {
                    counters.budgetLimitHitReason ??=
                      res.errorMessage ?? "Исчерпан лимит бюджета";
                  } else if (res.errorCode !== "BUDGET_EXCEEDED") {
                    counters.errorCount += 1;
                  }
                }
              },
              onExtractResult: (res) => {
                if (res.status === "ok" && res.sourceId) {
                  const found = registry
                    .listSources()
                    .find((s) => s.sourceKey === res.sourceId);
                  if (found) {
                    this.options.store.addSource(runId, found);
                  }
                } else if (res.status !== "ok") {
                  if (res.errorCode === "BUDGET_EXCEEDED" && !budget.isCancelled()) {
                    counters.budgetLimitHitReason ??=
                      res.errorMessage ?? "Исчерпан лимит бюджета";
                  } else {
                    counters.errorCount += 1;
                  }
                }
              },
              onToolEvent: (ev) => {
                this.emitEvent(
                  runId,
                  ev.role,
                  ev.eventType,
                  ev.message,
                  ev.payload
                );
              },
            }
          : undefined,
      });

      driverInput.registerAbortHook(() => {
        void handle.session.abort().catch(() => {});
      });

      const unsubscribe = handle.session.subscribe((event) => {
        if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta"
        ) {
          driverInput.onTextDelta?.(event.assistantMessageEvent.delta);
        } else if (event.type === "auto_retry_start") {
          counters.retryCount += 1;
          this.emitEvent(
            runId,
            driverInput.role,
            "llm_retry",
            `Повтор запроса к LLM (#${event.attempt}): ${event.errorMessage}`
          );
        }
      });

      try {
        await handle.session.prompt(driverInput.userPrompt, {
          expandPromptTemplates: false,
        });

        const text = handle.session.getLastAssistantText() ?? "";
        const stats = handle.session.getSessionStats();
        const hasTokens = stats.tokens.total > 0;

        return {
          text,
          llmCalls: Math.max(1, stats.assistantMessages),
          inputTokens: hasTokens ? stats.tokens.input : null,
          outputTokens: hasTokens ? stats.tokens.output : null,
          totalTokens: hasTokens ? stats.tokens.total : null,
          tokenUsageAvailable: hasTokens,
          modelName: handle.modelName,
          providerName: handle.providerName,
        };
      } finally {
        unsubscribe();
        handle.dispose();
      }
    };
  }

  async runResearch(input: StartResearchInput): Promise<ResearchRun> {
    const question = typeof input.question === "string" ? input.question.trim() : "";
    if (question.length < 5 || question.length > 1500) {
      throw new Error(
        "Исследовательский вопрос должен содержать от 5 до 1500 символов"
      );
    }

    const runId =
      input.runId ??
      `run-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const budget = new RunBudget(input.budget);
    const registry = new SourceRegistry();
    const startedAtMs = Date.now();

    const control: ActiveRunControl = {
      budget,
      abortSession: null,
    };
    this.activeRuns.set(runId, control);

    const counters = {
      llmCalls: 0,
      errorCount: 0,
      retryCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokenUsageSeen: false,
      modelName: input.modelId ?? "pi-default",
      providerName: input.providerId ?? "pi-runtime",
      budgetLimitHitReason: null as string | null,
    };

    this.options.store.createRun({
      id: runId,
      question,
      mode: input.mode,
      modelName: counters.modelName,
      providerName: counters.providerName,
      budget: budget.config,
      startedAt: new Date(startedAtMs).toISOString(),
    });

    this.emitEvent(
      runId,
      "system",
      "run_started",
      `Запущено исследование (${input.mode === "tribunal" ? "Трибунал: Разведчик → Скептик → Арбитр" : "Быстрый режим"})`,
      { mode: input.mode, budget: budget.config }
    );

    const buildToolkitForRole = (
      role: Exclude<AgentRole, "system">
    ): RoleTurnToolkit => ({
      signal: budget.signal,
      search: async (searchInput) => {
        const res = await executeWebSearch(searchInput, {
          budget,
          tavilyApiKey: this.options.tavilyApiKey,
          enableFallback: this.options.enableSearchFallback,
          fetchFn: this.options.fetchFn,
          onEvent: (ev) =>
            this.emitEvent(runId, role, ev.type, ev.message, ev.payload),
        });
        counters.retryCount += res.retryCount;
        if (res.status === "error") {
          if (res.errorCode === "BUDGET_EXCEEDED" && !budget.isCancelled()) {
            counters.budgetLimitHitReason ??=
              res.errorMessage ?? "Исчерпан лимит поисковых вызовов";
          } else if (res.errorCode !== "BUDGET_EXCEEDED") {
            counters.errorCount += 1;
          }
        }
        this.syncProgressMetrics(runId, budget, counters);
        return res;
      },
      extractPage: async (extractInput) => {
        const res = await executeExtractPage(extractInput, {
          budget,
          registry,
          dnsLookupFn: this.options.dnsLookupFn,
          fetchFn: this.options.fetchFn,
          onEvent: (ev) =>
            this.emitEvent(runId, role, ev.type, ev.message, ev.payload),
        });
        if (res.status === "ok" && res.sourceId) {
          const found = registry
            .listSources()
            .find((s) => s.sourceKey === res.sourceId);
          if (found) {
            this.options.store.addSource(runId, found);
          }
        } else if (res.status !== "ok") {
          if (res.errorCode === "BUDGET_EXCEEDED" && !budget.isCancelled()) {
            counters.budgetLimitHitReason ??=
              res.errorMessage ?? "Исчерпан лимит чтения страниц";
          } else {
            counters.errorCount += 1;
          }
        }
        this.syncProgressMetrics(runId, budget, counters);
        return res;
      },
    });

    const driver: RoleExecutionDriver =
      this.options.roleDriver ??
      this.createDefaultPiDriver(runId, budget, registry, counters);

    const partialNotes: string[] = [];
    let rawFinalReport = "";
    let finalStatus: RunStatus = "COMPLETED";
    let stopReason: string | null = "completed";

    const absorbRoleResult = (res: RoleDriverResult) => {
      counters.llmCalls += res.llmCalls;
      counters.modelName = res.modelName || counters.modelName;
      counters.providerName = res.providerName || counters.providerName;
      if (res.tokenUsageAvailable) {
        counters.tokenUsageSeen = true;
        counters.inputTokens += res.inputTokens ?? 0;
        counters.outputTokens += res.outputTokens ?? 0;
        counters.totalTokens += res.totalTokens ?? 0;
      }
      this.syncProgressMetrics(runId, budget, counters);
    };

    try {
      if (input.mode === "fast") {
        budget.assertCanContinue();
        this.emitEvent(
          runId,
          "scout",
          "role_started",
          "Исследователь приступил к планированию направлений, поиску и анализу источников"
        );

        const fastRes = await driver({
          role: "scout",
          systemPrompt: buildFastResearcherPrompt(),
          userPrompt: `Исследовательский вопрос пользователя:\n${question}`,
          enableResearchTools: true,
          toolkit: buildToolkitForRole("scout"),
          providerId: input.providerId,
          modelId: input.modelId,
          registerAbortHook: (fn) => {
            control.abortSession = fn;
          },
        });
        absorbRoleResult(fastRes);
        rawFinalReport = fastRes.text;
        partialNotes.push(fastRes.text);

        this.emitEvent(
          runId,
          "scout",
          "role_completed",
          "Исследователь завершил сбор материалов и подготовку черновика отчёта"
        );
      } else {
        // Режим «Трибунал»: Разведчик -> Скептик -> Арбитр
        budget.assertCanContinue();
        this.emitEvent(
          runId,
          "scout",
          "role_started",
          "Этап 1/3 Трибунала: Разведчик определяет направления и собирает первичные источники"
        );

        const scoutRes = await driver({
          role: "scout",
          systemPrompt: buildScoutPrompt(),
          userPrompt: `Исследовательский вопрос пользователя:\n${question}`,
          enableResearchTools: true,
          toolkit: buildToolkitForRole("scout"),
          providerId: input.providerId,
          modelId: input.modelId,
          registerAbortHook: (fn) => {
            control.abortSession = fn;
          },
        });
        absorbRoleResult(scoutRes);
        partialNotes.push(`### Сводка Разведчика\n${scoutRes.text}`);

        this.emitEvent(
          runId,
          "scout",
          "role_completed",
          `Разведчик завершил первичный сбор (прочитано источников: ${registry.listSources().length})`,
          { summaryPreview: scoutRes.text.slice(0, 400) }
        );

        // Проверяем, не нажал ли пользователь «Стоп» и не кончилось ли время перед Скептиком
        budget.assertCanContinue();

        if (!counters.budgetLimitHitReason) {
          this.emitEvent(
            runId,
            "skeptic",
            "role_started",
            "Этап 2/3 Трибунала: Скептик проверяет слабые места и запускает уточняющий контр-поиск"
          );

          const skepticPrompt = [
            `Исходный вопрос пользователя:\n${question}`,
            "",
            `Сводка Разведчика:\n${scoutRes.text}`,
            "",
            formatVerifiedRegistryForPrompt(registry.listSources()),
            "",
            "Найди пробелы, сомнительные места или нехватку данных, выполни дополнительный уточняющий поиск и чтение новых источников, затем выдай своё критическое заключение.",
          ].join("\n");

          const skepticRes = await driver({
            role: "skeptic",
            systemPrompt: buildSkepticPrompt(),
            userPrompt: skepticPrompt,
            enableResearchTools: true,
            toolkit: buildToolkitForRole("skeptic"),
            providerId: input.providerId,
            modelId: input.modelId,
            registerAbortHook: (fn) => {
              control.abortSession = fn;
            },
          });
          absorbRoleResult(skepticRes);
          partialNotes.push(`### Критика Скептика\n${skepticRes.text}`);

          this.emitEvent(
            runId,
            "skeptic",
            "role_completed",
            `Скептик завершил перепроверку (всего источников в реестре: ${registry.listSources().length})`,
            { summaryPreview: skepticRes.text.slice(0, 400) }
          );
        }

        budget.assertCanContinue();

        this.emitEvent(
          runId,
          "judge",
          "role_started",
          "Этап 3/3 Трибунала: Арбитр сопоставляет факты и формирует итоговый проверяемый отчёт"
        );

        const judgeUserPrompt = [
          `Исходный вопрос пользователя:\n${question}`,
          "",
          partialNotes.join("\n\n"),
          "",
          formatVerifiedRegistryForPrompt(registry.listSources()),
          "",
          "Сформируй финальный объективный отчёт строго по 6 обязательным разделам, опираясь исключительно на URL из Реестра прочитанных источников.",
        ].join("\n");

        const judgeRes = await driver({
          role: "judge",
          systemPrompt: buildJudgePrompt(),
          userPrompt: judgeUserPrompt,
          enableResearchTools: false,
          toolkit: buildToolkitForRole("judge"),
          providerId: input.providerId,
          modelId: input.modelId,
          registerAbortHook: (fn) => {
            control.abortSession = fn;
          },
        });
        absorbRoleResult(judgeRes);
        rawFinalReport = judgeRes.text;

        this.emitEvent(
          runId,
          "judge",
          "role_completed",
          "Арбитр сформировал итоговый отчёт"
        );
      }

      if (budget.isCancelled()) {
        finalStatus = "CANCELLED";
        stopReason =
          budget.getCancelReason() ?? "Остановлено пользователем";
      } else if (counters.budgetLimitHitReason) {
        finalStatus = "LIMIT_REACHED";
        stopReason = counters.budgetLimitHitReason;
      }
    } catch (err) {
      if (budget.isCancelled() || (err instanceof BudgetExceededError && err.code === "CANCELLED")) {
        finalStatus = "CANCELLED";
        stopReason =
          budget.getCancelReason() ??
          (err instanceof Error ? err.message : "Остановлено пользователем");
      } else if (err instanceof BudgetExceededError) {
        finalStatus = "LIMIT_REACHED";
        stopReason = err.message;
      } else {
        counters.errorCount += 1;
        finalStatus = "FAILED";
        stopReason = redactSecrets(
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      this.activeRuns.delete(runId);
    }

    // Формируем отчёт (полный или честный частичный при CANCELLED / LIMIT_REACHED / FAILED)
    const readSources = registry.listSources();
    let candidateMarkdown: string;

    if (finalStatus === "COMPLETED") {
      candidateMarkdown = ensureSixSectionsFormat(
        rawFinalReport,
        question,
        readSources
      );
    } else if (finalStatus === "LIMIT_REACHED" && rawFinalReport.trim().length > 0) {
      candidateMarkdown = ensureSixSectionsFormat(
        rawFinalReport,
        question,
        readSources,
        `Достигнут ресурсный лимит запуска: ${stopReason}`
      );
    } else {
      candidateMarkdown = buildPartialReportOnEarlyExit({
        question,
        mode: input.mode,
        reason: stopReason ?? finalStatus,
        partialNotes: partialNotes.filter(Boolean),
        sources: readSources,
      });
    }

    // Обязательная программная валидация всех ссылок отчёта по SourceRegistry (Вариант Б)
    const validation = validateReportSources(candidateMarkdown, registry);
    for (const warning of validation.warnings) {
      this.emitEvent(
        runId,
        "system",
        "source_validation_warning",
        warning,
        { unverifiedUrls: validation.unverifiedUrls }
      );
    }

    const durationMs = Math.max(1, Date.now() - startedAtMs);
    const budgetSnap = budget.getSnapshot();

    const finalMetrics: RunMetrics = {
      llmCalls: counters.llmCalls,
      toolCalls: budgetSnap.toolCalls,
      searchCalls: budgetSnap.searchCalls,
      extractCalls: budgetSnap.extractCalls,
      errorCount: counters.errorCount,
      retryCount: counters.retryCount,
      inputTokens: counters.tokenUsageSeen ? counters.inputTokens : null,
      outputTokens: counters.tokenUsageSeen ? counters.outputTokens : null,
      totalTokens: counters.tokenUsageSeen ? counters.totalTokens : null,
      tokenUsageAvailable: counters.tokenUsageSeen,
    };

    // Обновляем модель/провайдер в записи запуска и фиксируем завершение
    this.options.store.completeRun(runId, {
      status: finalStatus,
      stopReason,
      reportMarkdown: validation.sanitizedMarkdown,
      finishedAt: new Date().toISOString(),
      durationMs,
      metrics: finalMetrics,
      modelName: counters.modelName,
      providerName: counters.providerName,
    });

    // Сохраняем копию отчёта в Markdown-файл на диске
    const reportFilePath = path.join(this.options.reportsDir, `${runId}.md`);
    fs.writeFileSync(reportFilePath, validation.sanitizedMarkdown, "utf-8");

    this.emitEvent(
      runId,
      "system",
      `run_${finalStatus.toLowerCase()}`,
      `Исследование завершено со статусом ${finalStatus} (${durationMs} мс, источников: ${readSources.length})`,
      {
        status: finalStatus,
        stopReason,
        durationMs,
        verifiedSourcesCount: readSources.length,
        unverifiedUrlsCaught: validation.unverifiedUrls.length,
        reportFilePath,
      }
    );

    const savedRun = this.options.store.getRun(runId);
    if (!savedRun) {
      throw new Error(`Не удалось загрузить завершённый запуск ${runId}`);
    }
    return savedRun;
  }

  private syncProgressMetrics(
    runId: string,
    budget: RunBudget,
    counters: {
      llmCalls: number;
      errorCount: number;
      retryCount: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      tokenUsageSeen: boolean;
    }
  ): void {
    const snap = budget.getSnapshot();
    this.options.store.updateRunProgress(runId, {
      llmCalls: counters.llmCalls,
      toolCalls: snap.toolCalls,
      searchCalls: snap.searchCalls,
      extractCalls: snap.extractCalls,
      errorCount: counters.errorCount,
      retryCount: counters.retryCount,
      inputTokens: counters.tokenUsageSeen ? counters.inputTokens : null,
      outputTokens: counters.tokenUsageSeen ? counters.outputTokens : null,
      totalTokens: counters.tokenUsageSeen ? counters.totalTokens : null,
      tokenUsageAvailable: counters.tokenUsageSeen,
    });
  }
}
