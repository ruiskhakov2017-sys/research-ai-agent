/**
 * Адаптер агентного каркаса Pi (@earendil-works/pi-coding-agent v1.8.0):
 * 1) жёстко отключает все встроенные файловые и командные инструменты (bash, read, write, edit...);
 * 2) регистрирует исключительно контролируемые инструменты исследования (web_search, extract_page);
 * 3) выполняет обязательную runtime-самопроверку списка активных инструментов сессии;
 * 4) использует существующие OAuth-подписки Pi (ChatGPT Plus / Gemini Pro) с поддержкой резервных API-ключей из .env.
 */

import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RunBudget } from "../security/run-budget.ts";
import type { SourceRegistry } from "../security/source-validator.ts";
import type { DnsLookupFn } from "../security/ssrf-guard.ts";
import type { AgentRole } from "../shared/types.ts";
import {
  ExtractPageParamsSchema,
  executeExtractPage,
  type ExtractPageOutput,
} from "../tools/extract-page.ts";
import {
  executeWebSearch,
  type WebSearchOutput,
  WebSearchParamsSchema,
} from "../tools/web-search.ts";

const FORBIDDEN_BUILTIN_TOOLS = [
  "bash",
  "powershell",
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
];

export interface PiRoleToolsContext {
  role: AgentRole;
  budget: RunBudget;
  registry: SourceRegistry;
  tavilyApiKey?: string;
  enableSearchFallback?: boolean;
  dnsLookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  onSearchResult?: (res: WebSearchOutput) => void;
  onExtractResult?: (res: ExtractPageOutput) => void;
  onToolEvent?: (event: {
    role: AgentRole;
    eventType: string;
    message: string;
    payload?: Record<string, unknown>;
  }) => void;
}

export interface CreateRestrictedPiSessionInput {
  systemPrompt: string;
  enableResearchTools: boolean;
  toolsContext?: PiRoleToolsContext;
  providerId?: string;
  modelId?: string;
}

export interface RestrictedPiSessionHandle {
  session: AgentSession;
  activeToolNames: string[];
  modelName: string;
  providerName: string;
  dispose: () => void;
}

export interface AuthAvailabilitySummary {
  ready: boolean;
  configuredProviders: string[];
  selectedProvider: string | null;
  selectedModel: string | null;
  usingSubscription: boolean;
}

function buildResearchToolDefinitions(
  ctx: PiRoleToolsContext
): ToolDefinition[] {
  const webSearchTool = defineTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Поиск информации в публичном интернете. Возвращает заголовки, URL и краткие сниппеты. ВАЖНО: сниппеты нельзя использовать как доказательство без чтения самой страницы через extract_page.",
    parameters: WebSearchParamsSchema,
    execute: async (_toolCallId, params) => {
      const output = await executeWebSearch(
        {
          query: params.query,
          maxResults: params.maxResults,
          reason: params.reason,
        },
        {
          budget: ctx.budget,
          tavilyApiKey: ctx.tavilyApiKey,
          enableFallback: ctx.enableSearchFallback,
          fetchFn: ctx.fetchFn,
          onEvent: (ev) =>
            ctx.onToolEvent?.({
              role: ctx.role,
              eventType: ev.type,
              message: ev.message,
              payload: ev.payload,
            }),
        }
      );

      ctx.onSearchResult?.(output);

      if (output.status === "error") {
        return {
          content: [
            {
              type: "text",
              text: `Ошибка поиска (${output.errorCode}): ${output.errorMessage}`,
            },
          ],
          details: output,
          isError: true,
        };
      }

      if (output.results.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `Поиск по запросу "${output.query}" не дал результатов. Попробуй переформулировать запрос.`,
            },
          ],
          details: output,
        };
      }

      const formatted = [
        `Результаты поиска (провайдер: ${output.provider}, найдено: ${output.results.length}):`,
        ...output.results.map(
          (item, idx) =>
            `${idx + 1}. ${item.title}\n   URL: ${item.url}\n   Сниппет: ${item.snippet}`
        ),
        "",
        "НАПОМИНАНИЕ: Чтобы опереться на факт из любого найденного URL, обязательно вызови extract_page для чтения полного текста страницы.",
      ].join("\n");

      return {
        content: [{ type: "text", text: formatted }],
        details: output,
      };
    },
  });

  const extractPageTool = defineTool({
    name: "extract_page",
    label: "Extract Web Page Content",
    description:
      "Безопасное открытие и извлечение очищенного текста публичной веб-страницы. При успехе регистрирует страницу в Реестре прочитанных источников (S1, S2...).",
    parameters: ExtractPageParamsSchema,
    execute: async (_toolCallId, params) => {
      const output = await executeExtractPage(
        { url: params.url },
        {
          budget: ctx.budget,
          registry: ctx.registry,
          dnsLookupFn: ctx.dnsLookupFn,
          fetchFn: ctx.fetchFn,
          onEvent: (ev) =>
            ctx.onToolEvent?.({
              role: ctx.role,
              eventType: ev.type,
              message: ev.message,
              payload: ev.payload,
            }),
        }
      );

      ctx.onExtractResult?.(output);

      if (output.status !== "ok") {
        return {
          content: [
            {
              type: "text",
              text: `Не удалось прочитать страницу ${output.requestedUrl} (${output.errorCode}): ${output.errorMessage}. Этот URL НЕ добавлен в реестр прочитанных источников — не ссылайся на него.`,
            },
          ],
          details: output,
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: [
              `Страница успешно прочитана и зарегистрирована как [${output.sourceId}].`,
              `Заголовок: ${output.title}`,
              `Фактический URL: ${output.finalUrl}`,
              output.publishedDate ? `Дата публикации: ${output.publishedDate}` : "",
              `Длина текста: ${output.charCount} симв.${output.truncated ? " (обрезано по лимиту)" : ""}`,
              "",
              output.wrappedForModel ?? output.content ?? "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
        details: output,
      };
    },
  });

  return [webSearchTool, extractPageTool];
}

export async function createConfiguredModelRuntime(): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  // Подхватываем резервные ключи из .env, если для провайдера ещё не настроена OAuth-подписка Pi
  const envFallbacks: Array<{ providerId: string; envValue?: string }> = [
    { providerId: "openai", envValue: process.env.OPENAI_API_KEY },
    { providerId: "google", envValue: process.env.GEMINI_API_KEY },
    { providerId: "openrouter", envValue: process.env.OPENROUTER_API_KEY },
  ];

  for (const item of envFallbacks) {
    const key = item.envValue?.trim();
    if (key && !modelRuntime.hasConfiguredAuth(item.providerId)) {
      try {
        await modelRuntime.setRuntimeApiKey(item.providerId, key);
      } catch {
        // Игнорируем, если провайдер не зарегистрирован в текущем каталоге
      }
    }
  }

  return modelRuntime;
}

export async function inspectPiAuthAvailability(): Promise<AuthAvailabilitySummary> {
  const modelRuntime = await createConfiguredModelRuntime();
  const providers = modelRuntime.getProviders();
  const configuredProviders: string[] = [];
  let usingSubscription = false;

  for (const p of providers) {
    if (modelRuntime.hasConfiguredAuth(p.id)) {
      configuredProviders.push(p.id);
      if (
        modelRuntime.isUsingSubscription(p.id) ||
        modelRuntime.isUsingOAuth(p.id)
      ) {
        usingSubscription = true;
      }
    }
  }

  const availableModels = await modelRuntime.getAvailable();
  const firstModel = availableModels[0] ?? null;

  return {
    ready: configuredProviders.length > 0 && firstModel !== null,
    configuredProviders,
    selectedProvider: firstModel ? String(firstModel.provider) : null,
    selectedModel: firstModel ? String(firstModel.id) : null,
    usingSubscription,
  };
}

export function assertAllowedToolsOnly(
  activeTools: string[],
  enableResearchTools: boolean
): void {
  for (const forbidden of FORBIDDEN_BUILTIN_TOOLS) {
    if (activeTools.includes(forbidden)) {
      throw new Error(
        `Нарушение политики безопасности: в сессии Pi обнаружен запрещённый встроенный инструмент '${forbidden}'`
      );
    }
  }

  const allowedSet = enableResearchTools
    ? new Set(["web_search", "extract_page"])
    : new Set<string>();

  for (const toolName of activeTools) {
    if (!allowedSet.has(toolName)) {
      throw new Error(
        `Нарушение политики безопасности: обнаружен неразрешённый инструмент '${toolName}'`
      );
    }
  }

  if (enableResearchTools && activeTools.length !== 2) {
    throw new Error(
      `Ожидались ровно 2 исследовательских инструмента, но активны: [${activeTools.join(", ")}]`
    );
  }
}

export async function createRestrictedPiSession(
  input: CreateRestrictedPiSessionInput
): Promise<RestrictedPiSessionHandle> {
  const cwd = process.cwd();
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.inMemory();
  const modelRuntime = await createConfiguredModelRuntime();

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => input.systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();

  let selectedModel =
    input.providerId && input.modelId
      ? modelRuntime.getModel(input.providerId, input.modelId)
      : undefined;

  if (!selectedModel) {
    const available = await modelRuntime.getAvailable();
    // Предпочитаем подписочные провайдеры (openai-codex / google), если доступны
    selectedModel =
      available.find((m) =>
        modelRuntime.isUsingSubscription(String(m.provider))
      ) ?? available[0];
  }

  const customTools =
    input.enableResearchTools && input.toolsContext
      ? buildResearchToolDefinitions(input.toolsContext)
      : [];

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: selectedModel,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader,
    noTools: input.enableResearchTools ? "builtin" : "all",
    tools: input.enableResearchTools ? ["web_search", "extract_page"] : [],
    excludeTools: FORBIDDEN_BUILTIN_TOOLS,
    customTools,
  });

  // Обязательная самопроверка безопасности до передачи сессии вызывающему коду
  const activeToolNames = session.getActiveToolNames();
  try {
    assertAllowedToolsOnly(activeToolNames, input.enableResearchTools);
  } catch (err) {
    session.dispose();
    throw err;
  }

  const currentModel = session.model;
  return {
    session,
    activeToolNames,
    modelName: currentModel ? String(currentModel.id) : "unconfigured",
    providerName: currentModel ? String(currentModel.provider) : "unconfigured",
    dispose: () => session.dispose(),
  };
}
