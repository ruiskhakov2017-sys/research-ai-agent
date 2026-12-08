/**
 * Общие типы и контракты локального исследовательского AI-агента.
 */

export type ResearchMode = "fast" | "tribunal";

export type RunStatus =
  | "RUNNING"
  | "COMPLETED"
  | "CANCELLED"
  | "LIMIT_REACHED"
  | "FAILED";

export type AgentRole = "system" | "scout" | "skeptic" | "judge";

export interface BudgetConfig {
  /** Максимальная длительность всего исследования в миллисекундах (по умолчанию 180 000 = 3 минуты) */
  maxDurationMs: number;
  /** Общий потолок вызовов всех инструментов за одно исследование (по умолчанию 16) */
  maxToolCalls: number;
  /** Максимум поисковых запросов web_search (по умолчанию 8) */
  maxSearchCalls: number;
  /** Максимум открытий страниц extract_page (по умолчанию 10) */
  maxPageExtracts: number;
  /** Максимальный размер скачиваемого тела веб-страницы в байтах (по умолчанию 2 МБ) */
  maxDownloadBytes: number;
  /** Максимальная длина очищенного текста одной статьи в символах (по умолчанию 15 000) */
  maxExtractedChars: number;
}

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  maxDurationMs: 180_000,
  maxToolCalls: 16,
  maxSearchCalls: 8,
  maxPageExtracts: 10,
  maxDownloadBytes: 2_000_000,
  maxExtractedChars: 15_000,
};

export interface RegisteredSource {
  sourceKey: string;
  requestedUrl: string;
  finalUrl: string;
  normalizedUrl: string;
  title: string;
  publishedDate: string | null;
  charCount: number;
  excerpt: string;
  fetchedAt: string;
}

export interface ReportValidationResult {
  sanitizedMarkdown: string;
  verifiedUrls: string[];
  unverifiedUrls: string[];
  warnings: string[];
}

export interface RunMetrics {
  llmCalls: number;
  toolCalls: number;
  searchCalls: number;
  extractCalls: number;
  errorCount: number;
  retryCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokenUsageAvailable: boolean;
}

export interface ResearchRun {
  id: string;
  question: string;
  mode: ResearchMode;
  status: RunStatus;
  stopReason: string | null;
  modelName: string;
  providerName: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  metrics: RunMetrics;
  reportMarkdown: string | null;
  budget: BudgetConfig;
}

export interface RunEvent {
  id?: number;
  runId: string;
  seq: number;
  timestamp: string;
  role: AgentRole;
  eventType: string;
  message: string;
  payload?: Record<string, unknown> | null;
}
