/**
 * Tool 2 — Web Page Content Extraction:
 * безопасное скачивание и очистка текста публичных веб-страниц с проверкой SSRF
 * на каждом шаге HTTP-редиректа, потоковым лимитом байтов, парсингом Readability
 * и регистрацией в SourceRegistry только после успешного извлечения содержимого.
 */

import { Readability } from "@mozilla/readability";
import { Type } from "@sinclair/typebox";
import { parseHTML } from "linkedom";
import { redactSecrets } from "../security/log-redactor.ts";
import {
  BudgetExceededError,
  type RunBudget,
} from "../security/run-budget.ts";
import {
  type SourceRegistry,
  wrapUntrustedWebContent,
} from "../security/source-validator.ts";
import {
  type DnsLookupFn,
  validatePublicUrl,
} from "../security/ssrf-guard.ts";

export const ExtractPageParamsSchema = Type.Object({
  url: Type.String({
    minLength: 8,
    maxLength: 2048,
    description: "Публичный HTTP/HTTPS URL страницы для чтения и анализа",
  }),
});

export interface ExtractPageInput {
  url: string;
}

export type ExtractPageErrorCode =
  | "VALIDATION_ERROR"
  | "BUDGET_EXCEEDED"
  | "SSRF_BLOCKED"
  | "REDIRECT_LIMIT"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "DOWNLOAD_SIZE_LIMIT"
  | "TIMEOUT"
  | "HTTP_ERROR"
  | "EMPTY_CONTENT"
  | "NETWORK_ERROR";

export interface ExtractPageOutput {
  status: "ok" | "blocked" | "error";
  sourceId?: string;
  requestedUrl: string;
  finalUrl?: string;
  title?: string;
  publishedDate?: string | null;
  content?: string;
  wrappedForModel?: string;
  charCount?: number;
  truncated?: boolean;
  errorCode?: ExtractPageErrorCode;
  errorMessage?: string;
}

export interface ExtractPageToolOptions {
  budget: RunBudget;
  registry: SourceRegistry;
  timeoutMs?: number;
  maxRedirects?: number;
  dnsLookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  onEvent?: (event: {
    type:
      | "extract_start"
      | "extract_blocked"
      | "extract_complete"
      | "extract_error";
    message: string;
    payload?: Record<string, unknown>;
  }) => void;
}

const ALLOWED_TEXT_MIME_PREFIXES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "application/xml",
  "text/xml",
];

function isSupportedTextContentType(rawContentType: string | null): boolean {
  if (!rawContentType) return true;
  const mime = rawContentType.split(";")[0].trim().toLowerCase();
  if (!mime) return true;
  return ALLOWED_TEXT_MIME_PREFIXES.some((allowed) => mime === allowed);
}

function normalizeTextWhitespace(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractPublishedDateFromDoc(doc: Document): string | null {
  const selectors = [
    'meta[property="article:published_time"]',
    'meta[name="pubdate"]',
    'meta[name="publishdate"]',
    'meta[name="date"]',
    'meta[itemprop="datePublished"]',
  ];

  for (const sel of selectors) {
    const el = doc.querySelector(sel);
    const val = el?.getAttribute("content")?.trim();
    if (val) return val.slice(0, 64);
  }

  const timeEl = doc.querySelector("time[datetime]");
  const dt = timeEl?.getAttribute("datetime")?.trim();
  if (dt) return dt.slice(0, 64);

  return null;
}

function parseCleanArticle(
  rawBody: string,
  contentType: string | null,
  fallbackUrl: string
): { title: string; publishedDate: string | null; text: string } {
  const mime = (contentType ?? "text/html").split(";")[0].trim().toLowerCase();
  if (mime === "text/plain" || mime === "text/markdown") {
    return {
      title: fallbackUrl,
      publishedDate: null,
      text: normalizeTextWhitespace(rawBody),
    };
  }

  const { document } = parseHTML(rawBody);
  const doc = document as unknown as Document;

  const publishedDate = extractPublishedDateFromDoc(doc);
  const rawTitle = (doc.title ?? "").replace(/\s+/g, " ").trim();

  // Удаляем заведомо опасные/шумные узлы перед запуском Readability и fallback
  for (const noisy of Array.from(
    doc.querySelectorAll("script, style, noscript, template, iframe, svg")
  )) {
    noisy.remove();
  }

  let parsedArticle: ReturnType<Readability["parse"]> = null;
  try {
    parsedArticle = new Readability(doc).parse();
  } catch {
    parsedArticle = null;
  }

  if (parsedArticle && parsedArticle.textContent && parsedArticle.textContent.trim().length >= 40) {
    return {
      title:
        (parsedArticle.title ?? "").replace(/\s+/g, " ").trim() ||
        rawTitle ||
        fallbackUrl,
      publishedDate: parsedArticle.publishedTime?.trim() || publishedDate,
      text: normalizeTextWhitespace(parsedArticle.textContent),
    };
  }

  // Fallback для коротких технических страниц документации
  for (const layoutNode of Array.from(
    doc.querySelectorAll("nav, footer, header, aside")
  )) {
    layoutNode.remove();
  }

  const fallbackText = normalizeTextWhitespace(doc.body?.textContent ?? "");
  return {
    title: rawTitle || fallbackUrl,
    publishedDate,
    text: fallbackText,
  };
}

async function readBodyWithByteLimit(
  response: Response,
  budget: RunBudget
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > 0) {
      budget.assertDownloadWithinLimit(declaredLength);
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        budget.assertDownloadWithinLimit(totalBytes);
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

export async function executeExtractPage(
  input: ExtractPageInput,
  options: ExtractPageToolOptions
): Promise<ExtractPageOutput> {
  const requestedUrl = typeof input?.url === "string" ? input.url.trim() : "";
  if (!requestedUrl || requestedUrl.length > 2048) {
    return {
      status: "error",
      requestedUrl,
      errorCode: "VALIDATION_ERROR",
      errorMessage: "Некорректный или слишком длинный URL страницы",
    };
  }

  try {
    options.budget.consumeExtractCall();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "error",
      requestedUrl,
      errorCode: "BUDGET_EXCEEDED",
      errorMessage: msg,
    };
  }

  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  options.onEvent?.({
    type: "extract_start",
    message: `Чтение страницы: ${requestedUrl}`,
    payload: { url: requestedUrl },
  });

  let currentUrl = requestedUrl;
  let finalResponse: Response | null = null;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      options.budget.assertCanContinue();

      // Проверка SSRF выполняется на исходном URL и на КАЖДОМ шаге редиректа
      const ssrfCheck = await validatePublicUrl(
        currentUrl,
        options.dnsLookupFn
      );
      if (!ssrfCheck.allowed) {
        options.onEvent?.({
          type: "extract_blocked",
          message: `Заблокирован доступ к URL (${ssrfCheck.reason})`,
          payload: { requestedUrl, blockedUrl: currentUrl, hop },
        });
        return {
          status: "blocked",
          requestedUrl,
          finalUrl: currentUrl,
          errorCode: "SSRF_BLOCKED",
          errorMessage: ssrfCheck.reason ?? "Заблокировано политикой SSRF",
        };
      }

      const signal = AbortSignal.any([
        options.budget.signal,
        AbortSignal.timeout(timeoutMs),
      ]);

      const response = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; ResearchAIAgent/0.1; +local-educational-agent)",
          Accept:
            "text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location) {
          return {
            status: "error",
            requestedUrl,
            finalUrl: currentUrl,
            errorCode: "HTTP_ERROR",
            errorMessage: `Редирект HTTP ${response.status} без заголовка Location`,
          };
        }
        if (hop >= maxRedirects) {
          return {
            status: "error",
            requestedUrl,
            finalUrl: currentUrl,
            errorCode: "REDIRECT_LIMIT",
            errorMessage: `Превышен лимит перенаправлений (${maxRedirects})`,
          };
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      finalResponse = response;
      break;
    }

    if (!finalResponse) {
      return {
        status: "error",
        requestedUrl,
        errorCode: "NETWORK_ERROR",
        errorMessage: "Не удалось получить ответ страницы",
      };
    }

    if (!finalResponse.ok) {
      await finalResponse.body?.cancel().catch(() => {});
      const msg = `Страница вернула HTTP ${finalResponse.status}`;
      options.onEvent?.({
        type: "extract_error",
        message: `${msg} (${currentUrl})`,
        payload: { url: currentUrl, status: finalResponse.status },
      });
      return {
        status: "error",
        requestedUrl,
        finalUrl: currentUrl,
        errorCode: "HTTP_ERROR",
        errorMessage: msg,
      };
    }

    const contentType = finalResponse.headers.get("content-type");
    if (!isSupportedTextContentType(contentType)) {
      await finalResponse.body?.cancel().catch(() => {});
      const msg = `Неподдерживаемый тип содержимого '${contentType}' (ожидается текстовая/HTML страница)`;
      options.onEvent?.({
        type: "extract_error",
        message: msg,
        payload: { url: currentUrl, contentType },
      });
      return {
        status: "error",
        requestedUrl,
        finalUrl: currentUrl,
        errorCode: "UNSUPPORTED_CONTENT_TYPE",
        errorMessage: msg,
      };
    }

    const rawBody = await readBodyWithByteLimit(finalResponse, options.budget);
    const parsed = parseCleanArticle(rawBody, contentType, currentUrl);

    if (!parsed.text || parsed.text.trim().length < 15) {
      return {
        status: "error",
        requestedUrl,
        finalUrl: currentUrl,
        errorCode: "EMPTY_CONTENT",
        errorMessage:
          "Страница не содержит доступного текстового содержимого (возможно, пустой клиентский SPA)",
      };
    }

    const truncatedResult = options.budget.truncateExtractedText(parsed.text);

    // Регистрация в SourceRegistry происходит ТОЛЬКО после успешного получения текста!
    const registered = options.registry.registerReadPage({
      requestedUrl,
      finalUrl: currentUrl,
      title: parsed.title,
      content: truncatedResult.text,
      publishedDate: parsed.publishedDate,
    });

    const wrapped = wrapUntrustedWebContent(
      registered.sourceKey,
      currentUrl,
      registered.title,
      truncatedResult.text
    );

    options.onEvent?.({
      type: "extract_complete",
      message: `Прочитан источник [${registered.sourceKey}]: "${registered.title}" (${registered.charCount} симв.)`,
      payload: {
        sourceId: registered.sourceKey,
        url: currentUrl,
        title: registered.title,
        charCount: registered.charCount,
        truncated: truncatedResult.truncated,
      },
    });

    return {
      status: "ok",
      sourceId: registered.sourceKey,
      requestedUrl,
      finalUrl: currentUrl,
      title: registered.title,
      publishedDate: registered.publishedDate,
      content: truncatedResult.text,
      wrappedForModel: wrapped,
      charCount: registered.charCount,
      truncated: truncatedResult.truncated,
    };
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      const code: ExtractPageErrorCode =
        err.code === "DOWNLOAD_SIZE_LIMIT"
          ? "DOWNLOAD_SIZE_LIMIT"
          : "BUDGET_EXCEEDED";
      options.onEvent?.({
        type: "extract_error",
        message: err.message,
        payload: { url: currentUrl, errorCode: code },
      });
      return {
        status: "error",
        requestedUrl,
        finalUrl: currentUrl,
        errorCode: code,
        errorMessage: err.message,
      };
    }

    if (err instanceof Error && err.name === "TimeoutError") {
      return {
        status: "error",
        requestedUrl,
        finalUrl: currentUrl,
        errorCode: "TIMEOUT",
        errorMessage: `Превышено время ожидания ответа страницы (${timeoutMs} мс)`,
      };
    }

    return {
      status: "error",
      requestedUrl,
      finalUrl: currentUrl,
      errorCode: "NETWORK_ERROR",
      errorMessage: redactSecrets(
        err instanceof Error ? err.message : String(err)
      ),
    };
  }
}
