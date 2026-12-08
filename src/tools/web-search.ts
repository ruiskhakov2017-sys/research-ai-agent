/**
 * Tool 1 — Web Search:
 * поиск информации в интернете через Tavily Search API с контролируемыми повторами
 * временных ошибок и автоматическим запасным режимом без ключа (DuckDuckGo HTML -> Wikipedia API).
 */

import { Type } from "@sinclair/typebox";
import { parseHTML } from "linkedom";
import {
  BudgetExceededError,
  type RunBudget,
} from "../security/run-budget.ts";
import { redactSecrets } from "../security/log-redactor.ts";

export const WebSearchParamsSchema = Type.Object({
  query: Type.String({
    minLength: 3,
    maxLength: 300,
    description: "Поисковый запрос (3..300 символов)",
  }),
  maxResults: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 10,
      description: "Максимальное количество результатов (1..10, по умолчанию 5)",
    })
  ),
  reason: Type.Optional(
    Type.String({
      maxLength: 300,
      description: "Причина поискового запроса или уточнения (для наблюдаемости FR05/FR09)",
    })
  ),
});

export interface WebSearchInput {
  query: string;
  maxResults?: number;
  reason?: string;
}

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchErrorCode =
  | "VALIDATION_ERROR"
  | "BUDGET_EXCEEDED"
  | "TIMEOUT"
  | "RATE_LIMIT"
  | "AUTH_ERROR"
  | "PROVIDER_ERROR";

export interface WebSearchOutput {
  status: "ok" | "empty" | "error";
  provider: string;
  query: string;
  results: SearchResultItem[];
  retryCount: number;
  errorCode?: WebSearchErrorCode;
  errorMessage?: string;
}

export interface WebSearchToolOptions {
  budget: RunBudget;
  tavilyApiKey?: string;
  enableFallback?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchFn?: typeof fetch;
  onEvent?: (event: {
    type: "search_start" | "search_retry" | "search_complete" | "search_error";
    message: string;
    payload?: Record<string, unknown>;
  }) => void;
}

class SearchProviderHttpError extends Error {
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly errorCode: WebSearchErrorCode;

  constructor(
    statusCode: number,
    message: string,
    errorCode: WebSearchErrorCode,
    retryable: boolean
  ) {
    super(message);
    this.name = "SearchProviderHttpError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.retryable = retryable;
  }
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function unwrapDuckDuckGoUrl(rawHref: string): string | null {
  try {
    const normalized = rawHref.startsWith("//") ? `https:${rawHref}` : rawHref;
    const parsed = new URL(normalized, "https://html.duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    const candidate = uddg ? decodeURIComponent(uddg) : parsed.toString();
    const check = new URL(candidate);
    if (check.protocol === "http:" || check.protocol === "https:") {
      return check.toString();
    }
    return null;
  } catch {
    return null;
  }
}

async function queryTavily(
  query: string,
  maxResults: number,
  apiKey: string,
  signal: AbortSignal,
  fetchFn: typeof fetch
): Promise<SearchResultItem[]> {
  const res = await fetchFn("https://api.tavily.com/search", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
    }),
  });

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new SearchProviderHttpError(
        res.status,
        `Ошибка авторизации поискового провайдера Tavily (HTTP ${res.status})`,
        "AUTH_ERROR",
        false
      );
    }
    if (res.status === 429) {
      throw new SearchProviderHttpError(
        429,
        "Превышен лимит частоты запросов Tavily (HTTP 429)",
        "RATE_LIMIT",
        true
      );
    }
    const retryable = res.status >= 500;
    throw new SearchProviderHttpError(
      res.status,
      `Ошибка поискового провайдера Tavily (HTTP ${res.status})`,
      "PROVIDER_ERROR",
      retryable
    );
  }

  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };

  const items: SearchResultItem[] = [];
  for (const item of data.results ?? []) {
    if (!item.url) continue;
    items.push({
      title: (item.title ?? item.url).trim(),
      url: item.url.trim(),
      snippet: (item.content ?? "").trim().slice(0, 500),
    });
    if (items.length >= maxResults) break;
  }
  return items;
}

async function queryDuckDuckGoFallback(
  query: string,
  maxResults: number,
  signal: AbortSignal,
  fetchFn: typeof fetch
): Promise<SearchResultItem[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetchFn(url, {
    method: "GET",
    signal,
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
    },
  });

  if (res.status === 429 || res.status === 202) {
    throw new SearchProviderHttpError(
      res.status,
      `DuckDuckGo ограничил частоту запросов (HTTP ${res.status})`,
      "RATE_LIMIT",
      false
    );
  }
  if (!res.ok) {
    throw new SearchProviderHttpError(
      res.status,
      `DuckDuckGo вернул HTTP ${res.status}`,
      "PROVIDER_ERROR",
      res.status >= 500
    );
  }

  const html = await res.text();
  const { document } = parseHTML(html);
  const resultNodes = Array.from(document.querySelectorAll(".result"));
  const items: SearchResultItem[] = [];

  for (const node of resultNodes) {
    const linkEl = node.querySelector("a.result__a");
    if (!linkEl) continue;
    const rawHref = linkEl.getAttribute("href") ?? "";
    const cleanUrl = unwrapDuckDuckGoUrl(rawHref);
    if (!cleanUrl || cleanUrl.includes("duckduckgo.com/y.js")) continue;

    const snippetEl = node.querySelector(".result__snippet");
    const title = (linkEl.textContent ?? cleanUrl).replace(/\s+/g, " ").trim();
    const snippet = (snippetEl?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);

    items.push({ title, url: cleanUrl, snippet });
    if (items.length >= maxResults) break;
  }

  return items;
}

async function queryWikipediaFallback(
  query: string,
  maxResults: number,
  signal: AbortSignal,
  fetchFn: typeof fetch
): Promise<SearchResultItem[]> {
  const lang = /[а-яё]/i.test(query) ? "ru" : "en";
  const apiUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query
  )}&srlimit=${maxResults}&utf8=1&format=json`;

  const res = await fetchFn(apiUrl, {
    method: "GET",
    signal,
    headers: {
      "User-Agent": "ResearchAIAgent/0.1 (local-educational-project)",
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    throw new SearchProviderHttpError(
      res.status,
      `Wikipedia API вернул HTTP ${res.status}`,
      "PROVIDER_ERROR",
      res.status >= 500
    );
  }

  const data = (await res.json()) as {
    query?: { search?: Array<{ title: string; snippet: string }> };
  };

  const items: SearchResultItem[] = [];
  for (const entry of data.query?.search ?? []) {
    const cleanSnippet = entry.snippet
      .replace(/<[^>]+>/g, "")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .trim();
    const pageUrl = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(
      entry.title.replace(/ /g, "_")
    )}`;
    items.push({
      title: `${entry.title} (Wikipedia)`,
      url: pageUrl,
      snippet: cleanSnippet.slice(0, 500),
    });
    if (items.length >= maxResults) break;
  }
  return items;
}

export async function executeWebSearch(
  input: WebSearchInput,
  options: WebSearchToolOptions
): Promise<WebSearchOutput> {
  const rawQuery = typeof input?.query === "string" ? input.query.trim() : "";
  if (rawQuery.length < 3 || rawQuery.length > 300) {
    return {
      status: "error",
      provider: "none",
      query: rawQuery,
      results: [],
      retryCount: 0,
      errorCode: "VALIDATION_ERROR",
      errorMessage: "Поисковый запрос должен содержать от 3 до 300 символов",
    };
  }

  const maxResults = input.maxResults ?? 5;
  if (
    !Number.isInteger(maxResults) ||
    maxResults < 1 ||
    maxResults > 10
  ) {
    return {
      status: "error",
      provider: "none",
      query: rawQuery,
      results: [],
      retryCount: 0,
      errorCode: "VALIDATION_ERROR",
      errorMessage: "Параметр maxResults должен быть целым числом от 1 до 10",
    };
  }

  try {
    options.budget.consumeSearchCall();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    options.onEvent?.({
      type: "search_error",
      message: `Поиск отклонён бюджетом: ${msg}`,
      payload: { query: rawQuery },
    });
    return {
      status: "error",
      provider: "none",
      query: rawQuery,
      results: [],
      retryCount: 0,
      errorCode: "BUDGET_EXCEEDED",
      errorMessage: msg,
    };
  }

  const tavilyKey = (
    options.tavilyApiKey ??
    process.env.TAVILY_API_KEY ??
    ""
  ).trim();
  const enableFallback = options.enableFallback !== false;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 350;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  if (!tavilyKey && !enableFallback) {
    return {
      status: "error",
      provider: "tavily",
      query: rawQuery,
      results: [],
      retryCount: 0,
      errorCode: "AUTH_ERROR",
      errorMessage: "Не задан TAVILY_API_KEY, а запасной режим отключён",
    };
  }

  const activeProviderName = tavilyKey ? "tavily" : "duckduckgo-fallback";
  options.onEvent?.({
    type: "search_start",
    message: `Поисковый запрос (${activeProviderName}): "${rawQuery}"`,
    payload: {
      query: rawQuery,
      maxResults,
      reason: input.reason ?? null,
      provider: activeProviderName,
    },
  });

  let retryCount = 0;
  let lastErrorCode: WebSearchErrorCode = "PROVIDER_ERROR";
  let lastErrorMessage = "Неизвестная ошибка поиска";

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      options.budget.assertCanContinue();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: "error",
        provider: activeProviderName,
        query: rawQuery,
        results: [],
        retryCount,
        errorCode: "BUDGET_EXCEEDED",
        errorMessage: msg,
      };
    }

    const attemptSignal = AbortSignal.any([
      options.budget.signal,
      AbortSignal.timeout(timeoutMs),
    ]);

    try {
      let results: SearchResultItem[];
      let usedProvider = activeProviderName;

      if (tavilyKey) {
        results = await queryTavily(
          rawQuery,
          maxResults,
          tavilyKey,
          attemptSignal,
          fetchFn
        );
      } else {
        try {
          results = await queryDuckDuckGoFallback(
            rawQuery,
            maxResults,
            attemptSignal,
            fetchFn
          );
          usedProvider = "duckduckgo-fallback";
        } catch {
          results = [];
        }

        if (results.length === 0) {
          results = await queryWikipediaFallback(
            rawQuery,
            maxResults,
            attemptSignal,
            fetchFn
          );
          usedProvider =
            results.length > 0 ? "wikipedia-fallback" : "duckduckgo-fallback";
        }
      }

      const status = results.length > 0 ? "ok" : "empty";
      options.onEvent?.({
        type: "search_complete",
        message: `Поиск завершён (${usedProvider}): найдено результатов — ${results.length}`,
        payload: {
          query: rawQuery,
          provider: usedProvider,
          resultCount: results.length,
          retryCount,
        },
      });

      return {
        status,
        provider: usedProvider,
        query: rawQuery,
        results,
        retryCount,
      };
    } catch (err) {
      if (options.budget.isCancelled()) {
        return {
          status: "error",
          provider: activeProviderName,
          query: rawQuery,
          results: [],
          retryCount,
          errorCode: "BUDGET_EXCEEDED",
          errorMessage:
            options.budget.getCancelReason() ?? "Остановлено пользователем",
        };
      }

      let isRetryable = false;
      if (err instanceof SearchProviderHttpError) {
        lastErrorCode = err.errorCode;
        lastErrorMessage = redactSecrets(err.message);
        isRetryable = err.retryable;
      } else if (err instanceof Error && err.name === "TimeoutError") {
        lastErrorCode = "TIMEOUT";
        lastErrorMessage = `Тайм-аут поискового запроса (${timeoutMs} мс)`;
        isRetryable = true;
      } else {
        lastErrorCode = "PROVIDER_ERROR";
        lastErrorMessage = redactSecrets(
          err instanceof Error ? err.message : String(err)
        );
        isRetryable = true;
      }

      if (!isRetryable || attempt >= maxRetries) {
        break;
      }

      retryCount += 1;
      options.onEvent?.({
        type: "search_retry",
        message: `Временный сбой поиска (${lastErrorCode}), повторная попытка #${retryCount}`,
        payload: { query: rawQuery, retryCount, errorCode: lastErrorCode },
      });

      try {
        await abortableSleep(
          retryDelayMs * retryCount,
          options.budget.signal
        );
      } catch {
        return {
          status: "error",
          provider: activeProviderName,
          query: rawQuery,
          results: [],
          retryCount,
          errorCode: "BUDGET_EXCEEDED",
          errorMessage:
            options.budget.getCancelReason() ?? "Остановлено во время ожидания повтора",
        };
      }
    }
  }

  options.onEvent?.({
    type: "search_error",
    message: `Ошибка поиска (${lastErrorCode}): ${lastErrorMessage}`,
    payload: { query: rawQuery, errorCode: lastErrorCode, retryCount },
  });

  return {
    status: "error",
    provider: activeProviderName,
    query: rawQuery,
    results: [],
    retryCount,
    errorCode: lastErrorCode,
    errorMessage: lastErrorMessage,
  };
}
