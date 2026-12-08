/**
 * Единый контроллер ресурсных лимитов и сигнала остановки на одно исследование.
 * В режиме «Трибунал» разделяется всеми ролями (Разведчик, Скептик, Арбитр).
 */

import { type BudgetConfig, DEFAULT_BUDGET_CONFIG } from "../shared/types.ts";

export type BudgetFailureCode =
  | "CANCELLED"
  | "DURATION_LIMIT"
  | "TOOL_CALL_LIMIT"
  | "SEARCH_CALL_LIMIT"
  | "EXTRACT_CALL_LIMIT"
  | "DOWNLOAD_SIZE_LIMIT";

export class BudgetExceededError extends Error {
  readonly code: BudgetFailureCode;

  constructor(code: BudgetFailureCode, message: string) {
    super(message);
    this.name = "BudgetExceededError";
    this.code = code;
  }
}

export class RunBudget {
  readonly config: BudgetConfig;
  private readonly clockFn: () => number;
  private readonly startedAtMs: number;
  private readonly abortController = new AbortController();

  private toolCalls = 0;
  private searchCalls = 0;
  private extractCalls = 0;
  private cancelled = false;
  private cancelReason: string | null = null;

  constructor(
    config?: Partial<BudgetConfig>,
    clockFn: () => number = () => Date.now()
  ) {
    this.config = { ...DEFAULT_BUDGET_CONFIG, ...config };
    this.clockFn = clockFn;
    this.startedAtMs = this.clockFn();
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  cancel(reason = "Исследование остановлено пользователем"): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.cancelReason = reason;
    this.abortController.abort(new BudgetExceededError("CANCELLED", reason));
  }

  isCancelled(): boolean {
    return this.cancelled;
  }

  getCancelReason(): string | null {
    return this.cancelReason;
  }

  getElapsedMs(): number {
    return Math.max(0, this.clockFn() - this.startedAtMs);
  }

  assertCanContinue(): void {
    if (this.cancelled) {
      throw new BudgetExceededError(
        "CANCELLED",
        this.cancelReason ?? "Исследование остановлено пользователем"
      );
    }
    const elapsed = this.getElapsedMs();
    if (elapsed > this.config.maxDurationMs) {
      throw new BudgetExceededError(
        "DURATION_LIMIT",
        `Превышен лимит времени исследования (${elapsed} мс > ${this.config.maxDurationMs} мс)`
      );
    }
  }

  consumeSearchCall(): void {
    this.assertCanContinue();
    if (this.searchCalls >= this.config.maxSearchCalls) {
      throw new BudgetExceededError(
        "SEARCH_CALL_LIMIT",
        `Достигнут лимит поисковых запросов (${this.config.maxSearchCalls})`
      );
    }
    if (this.toolCalls >= this.config.maxToolCalls) {
      throw new BudgetExceededError(
        "TOOL_CALL_LIMIT",
        `Достигнут общий лимит вызовов инструментов (${this.config.maxToolCalls})`
      );
    }
    this.searchCalls += 1;
    this.toolCalls += 1;
  }

  consumeExtractCall(): void {
    this.assertCanContinue();
    if (this.extractCalls >= this.config.maxPageExtracts) {
      throw new BudgetExceededError(
        "EXTRACT_CALL_LIMIT",
        `Достигнут лимит чтения веб-страниц (${this.config.maxPageExtracts})`
      );
    }
    if (this.toolCalls >= this.config.maxToolCalls) {
      throw new BudgetExceededError(
        "TOOL_CALL_LIMIT",
        `Достигнут общий лимит вызовов инструментов (${this.config.maxToolCalls})`
      );
    }
    this.extractCalls += 1;
    this.toolCalls += 1;
  }

  assertDownloadWithinLimit(bytesRead: number): void {
    this.assertCanContinue();
    if (bytesRead > this.config.maxDownloadBytes) {
      throw new BudgetExceededError(
        "DOWNLOAD_SIZE_LIMIT",
        `Размер страницы (${bytesRead} байт) превысил допустимый порог (${this.config.maxDownloadBytes} байт)`
      );
    }
  }

  truncateExtractedText(text: string): { text: string; truncated: boolean } {
    if (text.length <= this.config.maxExtractedChars) {
      return { text, truncated: false };
    }
    return {
      text: text.slice(0, this.config.maxExtractedChars),
      truncated: true,
    };
  }

  getSnapshot() {
    return {
      toolCalls: this.toolCalls,
      searchCalls: this.searchCalls,
      extractCalls: this.extractCalls,
      elapsedMs: this.getElapsedMs(),
      cancelled: this.cancelled,
      cancelReason: this.cancelReason,
      limits: this.config,
    };
  }
}
