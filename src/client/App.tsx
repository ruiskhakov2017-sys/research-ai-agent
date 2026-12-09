import React, { useEffect, useRef, useState } from "react";
import type {
  AgentRole,
  BudgetConfig,
  RegisteredSource,
  ResearchMode,
  ResearchRun,
  RunEvent,
} from "../shared/types.ts";
import { MarkdownReport } from "./MarkdownReport.tsx";

type UiTheme = "navy" | "light" | "warm";

interface SystemStatusResponse {
  ok: boolean;
  llm: {
    ready: boolean;
    configuredProviders: string[];
    selectedProvider: string | null;
    selectedModel: string | null;
    usingSubscription: boolean;
  };
  searchProvider: string;
  defaultBudget: BudgetConfig;
}

const ROLE_LABELS: Record<AgentRole, string> = {
  scout: "🟢 Разведчик",
  skeptic: "🟠 Скептик",
  judge: "🔵 Арбитр",
  system: "🛡️ Система",
};

const STATUS_LABELS: Record<string, string> = {
  RUNNING: "В РАБОТЕ",
  COMPLETED: "ГОТОВО",
  CANCELLED: "ОСТАНОВЛЕНО",
  LIMIT_REACHED: "ЛИМИТ ИСЧЕРПАН",
  FAILED: "ОШИБКА",
};

export function App() {
  const [theme, setTheme] = useState<UiTheme>(() => {
    const saved = localStorage.getItem("research_ui_theme");
    return saved === "light" || saved === "warm" || saved === "navy"
      ? saved
      : "navy";
  });

  const [systemStatus, setSystemStatus] =
    useState<SystemStatusResponse | null>(null);
  const [historyRuns, setHistoryRuns] = useState<ResearchRun[]>([]);

  const [question, setQuestion] = useState("");
  const [mode, setMode] = useState<ResearchMode>("tribunal");
  const [maxDurationSec, setMaxDurationSec] = useState(180);
  const [maxToolCalls, setMaxToolCalls] = useState(16);
  const [maxSearchCalls, setMaxSearchCalls] = useState(8);
  const [maxPageExtracts, setMaxPageExtracts] = useState(10);

  const [currentRun, setCurrentRun] = useState<ResearchRun | null>(null);
  const [currentSources, setCurrentSources] = useState<RegisteredSource[]>([]);
  const [currentEvents, setCurrentEvents] = useState<RunEvent[]>([]);
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("research_ui_theme", theme);
  }, [theme]);

  const loadSystemAndHistory = async () => {
    try {
      const [sysRes, runsRes] = await Promise.all([
        fetch("/api/system/status"),
        fetch("/api/runs"),
      ]);
      if (sysRes.ok) {
        const sysData = (await sysRes.json()) as SystemStatusResponse;
        setSystemStatus(sysData);
      }
      if (runsRes.ok) {
        const runsData = (await runsRes.json()) as { runs: ResearchRun[] };
        setHistoryRuns(runsData.runs);
      }
    } catch {
      // Игнорируем временную сетевую ошибку при старте
    }
  };

  useEffect(() => {
    void loadSystemAndHistory();
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  // Живой секундомер во время активного исследования
  useEffect(() => {
    if (!currentRun) {
      setLiveElapsedMs(0);
      return;
    }
    if (currentRun.status !== "RUNNING") {
      setLiveElapsedMs(currentRun.durationMs ?? 0);
      return;
    }
    const startMs = new Date(currentRun.startedAt).getTime();
    const tick = () => setLiveElapsedMs(Math.max(0, Date.now() - startMs));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [currentRun]);

  const subscribeToRunStream = (runId: string) => {
    eventSourceRef.current?.close();
    const es = new EventSource(`/api/runs/${runId}/stream`);
    eventSourceRef.current = es;

    es.addEventListener("snapshot", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        run: ResearchRun;
        sources: RegisteredSource[];
        events: RunEvent[];
        isActive: boolean;
      };
      setCurrentRun(data.run);
      setCurrentSources(data.sources);
      setCurrentEvents(data.events);
      setHistoryRuns((prev) =>
        prev.some((r) => r.id === data.run.id)
          ? prev.map((r) => (r.id === data.run.id ? data.run : r))
          : [data.run, ...prev]
      );
      if (!data.isActive && data.run.status !== "RUNNING") {
        es.close();
      }
    });

    es.addEventListener("update", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        event: RunEvent;
        run: ResearchRun | null;
        sources: RegisteredSource[];
      };
      if (data.run) {
        setCurrentRun(data.run);
        setHistoryRuns((prev) => {
          const idx = prev.findIndex((r) => r.id === data.run!.id);
          if (idx === -1) return [data.run!, ...prev];
          const copy = [...prev];
          copy[idx] = data.run!;
          return copy;
        });
      }
      setCurrentSources(data.sources);
      setCurrentEvents((prev) =>
        prev.some((ev) => ev.seq === data.event.seq)
          ? prev
          : [...prev, data.event]
      );
    });

    es.addEventListener("settled", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        run: ResearchRun;
        sources: RegisteredSource[];
        events: RunEvent[];
      };
      setCurrentRun(data.run);
      setCurrentSources(data.sources);
      setCurrentEvents(data.events);
      setHistoryRuns((prev) =>
        prev.some((r) => r.id === data.run.id)
          ? prev.map((r) => (r.id === data.run.id ? data.run : r))
          : [data.run, ...prev]
      );
      es.close();
      void loadSystemAndHistory();
    });
  };

  const handleStartResearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);

    const trimmed = question.trim();
    if (trimmed.length < 5) {
      setErrorBanner("Введите исследовательский вопрос (минимум 5 символов).");
      return;
    }

    try {
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: trimmed,
          mode,
          budget: {
            maxDurationMs: maxDurationSec * 1000,
            maxToolCalls,
            maxSearchCalls,
            maxPageExtracts,
          },
        }),
      });

      const data = (await res.json()) as {
        runId?: string;
        run?: ResearchRun;
        error?: string;
      };

      if (!res.ok || !data.runId) {
        setErrorBanner(data.error ?? "Не удалось запустить исследование");
        return;
      }

      if (data.run) {
        setCurrentRun(data.run);
        setHistoryRuns((prev) => [
          data.run!,
          ...prev.filter((r) => r.id !== data.run!.id),
        ]);
      }
      setCurrentSources([]);
      setCurrentEvents([]);
      subscribeToRunStream(data.runId);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Ошибка соединения с сервером"
      );
    }
  };

  const handleStopResearch = async () => {
    if (!currentRun) return;
    try {
      await fetch(`/api/runs/${currentRun.id}/stop`, { method: "POST" });
    } catch {
      // Состояние обновится через SSE
    }
  };

  const handleSelectHistoryRun = async (runId: string) => {
    setErrorBanner(null);
    eventSourceRef.current?.close();
    try {
      const res = await fetch(`/api/runs/${runId}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        run: ResearchRun;
        sources: RegisteredSource[];
        events: RunEvent[];
        isActive: boolean;
      };
      setCurrentRun(data.run);
      setCurrentSources(data.sources);
      setCurrentEvents(data.events);
      setQuestion(data.run.question);
      setMode(data.run.mode);
      if (data.isActive || data.run.status === "RUNNING") {
        subscribeToRunStream(runId);
      }
    } catch {
      setErrorBanner("Не удалось загрузить выбранное исследование из истории.");
    }
  };

  const handleResetToNew = () => {
    eventSourceRef.current?.close();
    setCurrentRun(null);
    setCurrentSources([]);
    setCurrentEvents([]);
    setQuestion("");
    setErrorBanner(null);
  };

  const applyStandardPreset = () => {
    setMaxDurationSec(180);
    setMaxToolCalls(16);
    setMaxSearchCalls(8);
    setMaxPageExtracts(10);
  };

  const applySmallDemoPreset = () => {
    setMaxDurationSec(30);
    setMaxToolCalls(2);
    setMaxSearchCalls(1);
    setMaxPageExtracts(1);
  };

  const handleCopyMarkdown = async () => {
    if (!currentRun?.reportMarkdown) return;
    await navigator.clipboard.writeText(currentRun.reportMarkdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const isRunning = currentRun?.status === "RUNNING";
  const activeBudget = currentRun?.budget ?? {
    maxDurationMs: maxDurationSec * 1000,
    maxToolCalls,
    maxSearchCalls,
    maxPageExtracts,
    maxDownloadBytes: 2_000_000,
    maxExtractedChars: 15_000,
  };

  const pct = (val: number, max: number) =>
    Math.min(100, Math.round((val / Math.max(1, max)) * 100));

  return (
    <div className="app-shell">
      {/* Верхняя панель */}
      <header className="top-bar">
        <div className="brand">
          <div className="brand-badge">RT</div>
          <div>
            <div className="brand-title">Research AI Tribunal</div>
            <div className="brand-subtitle">
              Локальный исследовательский агент на базе Pi Harness
            </div>
          </div>
        </div>

        <div className="top-controls">
          <div className="status-pill" data-testid="system-status-pill">
            <span
              className={`dot ${
                systemStatus?.llm.ready ? "dot-ok" : "dot-warn"
              }`}
            />
            <span>
              LLM:{" "}
              {systemStatus?.llm.selectedModel ??
                (systemStatus?.llm.ready ? "готов" : "ожидает входа Pi")}
              {systemStatus?.llm.usingSubscription ? " (Подписка)" : ""}
            </span>
          </div>

          <div className="status-pill">
            <span className="dot dot-ok" />
            <span>
              Поиск:{" "}
              {systemStatus?.searchProvider === "tavily"
                ? "Tavily API"
                : "Запасной (без ключа)"}
            </span>
          </div>

          <div
            className="theme-switcher"
            role="group"
            aria-label="Переключатель темы"
          >
            <button
              type="button"
              data-testid="theme-navy"
              className={`theme-btn ${theme === "navy" ? "active" : ""}`}
              onClick={() => setTheme("navy")}
            >
              🌙 Тёмно-синяя
            </button>
            <button
              type="button"
              data-testid="theme-light"
              className={`theme-btn ${theme === "light" ? "active" : ""}`}
              onClick={() => setTheme("light")}
            >
              ☀️ Светлая
            </button>
            <button
              type="button"
              data-testid="theme-warm"
              className={`theme-btn ${theme === "warm" ? "active" : ""}`}
              onClick={() => setTheme("warm")}
            >
              📜 Тёплая
            </button>
          </div>
        </div>
      </header>

      {/* Основная рабочая сетка из 3 колонок */}
      <div className="workspace-grid">
        {/* Левая панель: История запусков (FR08) */}
        <aside className="sidebar-left">
          <button
            type="button"
            className="new-run-btn"
            data-testid="new-research-btn"
            onClick={handleResetToNew}
          >
            + Новое исследование
          </button>

          <div className="section-caption">
            История исследований ({historyRuns.length})
          </div>

          <div className="history-list" data-testid="history-list">
            {historyRuns.length === 0 && (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Пока нет сохранённых запусков. Задайте первый вопрос в центре.
              </div>
            )}
            {historyRuns.map((run) => (
              <button
                key={run.id}
                type="button"
                data-testid={`history-item-${run.id}`}
                className={`history-item ${
                  currentRun?.id === run.id ? "selected" : ""
                }`}
                onClick={() => void handleSelectHistoryRun(run.id)}
              >
                <div className="history-q">{run.question}</div>
                <div className="history-meta">
                  <span className={`status-badge status-${run.status}`}>
                    {STATUS_LABELS[run.status] ?? run.status}
                  </span>
                  <span>
                    {run.mode === "tribunal" ? "⚖️ Трибунал" : "⚡ Быстрый"}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </aside>

        {/* Центральная панель: Ввод, Лимиты, Живой ход работы, Отчёт */}
        <main className="center-pane">
          <form className="composer-card" onSubmit={handleStartResearch}>
            <textarea
              data-testid="question-input"
              className="question-input"
              placeholder="Введите исследовательский вопрос (например: Что выбрать между Kafka, RabbitMQ и NATS для фоновой обработки видео с долгими задачами и повторами?)"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              disabled={isRunning}
            />

            {/* Всегда видимая панель быстрых настроек лимитов */}
            <div className="limits-bar" data-testid="limits-panel">
              <div className="limits-header">
                <span className="limits-title">
                  ⚙️ Контроль лимитов запуска (Guardrails Budget)
                </span>
                <div className="preset-group">
                  <button
                    type="button"
                    data-testid="preset-standard"
                    className="preset-btn"
                    onClick={applyStandardPreset}
                    disabled={isRunning}
                  >
                    Боевой стандарт (16 вызовов / 180с)
                  </button>
                  <button
                    type="button"
                    data-testid="preset-demo-small"
                    className="preset-btn"
                    onClick={applySmallDemoPreset}
                    disabled={isRunning}
                  >
                    Демо малого лимита (2 вызова / 30с)
                  </button>
                </div>
              </div>

              <div className="limits-grid">
                <div className="limit-field">
                  <label htmlFor="lim-duration">Время (сек)</label>
                  <input
                    id="lim-duration"
                    data-testid="limit-duration-input"
                    type="number"
                    min={5}
                    max={600}
                    value={maxDurationSec}
                    onChange={(e) => setMaxDurationSec(Number(e.target.value))}
                    disabled={isRunning}
                  />
                </div>
                <div className="limit-field">
                  <label htmlFor="lim-tools">Всего вызовов</label>
                  <input
                    id="lim-tools"
                    data-testid="limit-tools-input"
                    type="number"
                    min={1}
                    max={50}
                    value={maxToolCalls}
                    onChange={(e) => setMaxToolCalls(Number(e.target.value))}
                    disabled={isRunning}
                  />
                </div>
                <div className="limit-field">
                  <label htmlFor="lim-search">Макс. поисков</label>
                  <input
                    id="lim-search"
                    data-testid="limit-search-input"
                    type="number"
                    min={1}
                    max={25}
                    value={maxSearchCalls}
                    onChange={(e) => setMaxSearchCalls(Number(e.target.value))}
                    disabled={isRunning}
                  />
                </div>
                <div className="limit-field">
                  <label htmlFor="lim-pages">Макс. страниц</label>
                  <input
                    id="lim-pages"
                    data-testid="limit-pages-input"
                    type="number"
                    min={1}
                    max={25}
                    value={maxPageExtracts}
                    onChange={(e) => setMaxPageExtracts(Number(e.target.value))}
                    disabled={isRunning}
                  />
                </div>
              </div>
            </div>

            <div className="composer-toolbar">
              <div className="mode-selector">
                <button
                  type="button"
                  data-testid="mode-tribunal"
                  className={`mode-btn ${mode === "tribunal" ? "active" : ""}`}
                  onClick={() => setMode("tribunal")}
                  disabled={isRunning}
                >
                  ⚖️ Трибунал (Разведчик → Скептик → Арбитр)
                </button>
                <button
                  type="button"
                  data-testid="mode-fast"
                  className={`mode-btn ${mode === "fast" ? "active" : ""}`}
                  onClick={() => setMode("fast")}
                  disabled={isRunning}
                >
                  ⚡ Быстрый (1 агент)
                </button>
              </div>

              {isRunning ? (
                <button
                  type="button"
                  data-testid="stop-run-btn"
                  className="stop-btn"
                  onClick={() => void handleStopResearch()}
                >
                  ⏹ Остановить исследование
                </button>
              ) : (
                <button
                  type="submit"
                  data-testid="start-run-btn"
                  className="primary-btn"
                >
                  🚀 Запустить исследование
                </button>
              )}
            </div>

            {errorBanner && <div className="error-banner">{errorBanner}</div>}
          </form>

          {/* Живая хроника хода исследования (FR09) */}
          {currentEvents.length > 0 && (
            <section className="timeline-card" data-testid="events-timeline">
              <div className="card-header-row">
                <h2 className="card-title">
                  Живой ход исследования ({currentEvents.length} шагов)
                </h2>
                {currentRun && (
                  <span
                    className={`status-badge status-${currentRun.status}`}
                    data-testid="run-status-badge"
                  >
                    {STATUS_LABELS[currentRun.status] ?? currentRun.status}
                  </span>
                )}
              </div>

              <div className="events-feed">
                {currentEvents.map((ev) => {
                  const reason =
                    ev.payload && typeof ev.payload.reason === "string"
                      ? ev.payload.reason
                      : null;
                  return (
                    <div
                      key={ev.seq}
                      className={`event-row role-${ev.role}`}
                      data-testid={`event-row-${ev.eventType}`}
                    >
                      <span className="role-tag">
                        {ROLE_LABELS[ev.role] ?? ev.role}
                      </span>
                      <div className="event-body">
                        <div>{ev.message}</div>
                        {reason && (
                          <div className="event-reason">
                            Причина запроса: <em>{reason}</em>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Итоговый структурированный отчёт из 6 разделов (FR06, FR07) */}
          {currentRun?.reportMarkdown && (
            <section className="report-card" data-testid="report-card">
              <div className="card-header-row">
                <h2 className="card-title">
                  Итоговый структурированный отчёт
                </h2>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => void handleCopyMarkdown()}
                >
                  {copied ? "✓ Скопировано" : "📋 Копировать Markdown"}
                </button>
              </div>
              <MarkdownReport markdown={currentRun.reportMarkdown} />
            </section>
          )}
        </main>

        {/* Правая панель: Дашборд наблюдаемости и безопасности */}
        <aside className="sidebar-right" data-testid="telemetry-panel">
          <div className="section-caption">Наблюдаемость (Observability)</div>

          <div className="telemetry-box">
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                ID: {currentRun ? currentRun.id.slice(0, 18) : "—"}
              </span>
              {currentRun && (
                <span className={`status-badge status-${currentRun.status}`}>
                  {STATUS_LABELS[currentRun.status] ?? currentRun.status}
                </span>
              )}
            </div>

            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Модель:{" "}
              <strong>{currentRun?.modelName ?? "не запущено"}</strong>
            </div>

            {currentRun?.stopReason && (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Завершение: {currentRun.stopReason}
              </div>
            )}

            <div className="metrics-grid">
              <div className="metric-tile">
                <div className="metric-label">Длительность</div>
                <div className="metric-value" data-testid="metric-duration">
                  {(liveElapsedMs / 1000).toFixed(1)} с
                </div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">Вызовы LLM</div>
                <div className="metric-value" data-testid="metric-llm-calls">
                  {currentRun?.metrics.llmCalls ?? 0}
                </div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">Токены</div>
                <div className="metric-value" data-testid="metric-tokens">
                  {currentRun
                    ? currentRun.metrics.tokenUsageAvailable
                      ? currentRun.metrics.totalTokens
                      : "недоступно"
                    : "—"}
                </div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">Ошибки / Повторы</div>
                <div className="metric-value">
                  {currentRun?.metrics.errorCount ?? 0} /{" "}
                  {currentRun?.metrics.retryCount ?? 0}
                </div>
              </div>
            </div>

            {/* Полоски расхода бюджетов */}
            <div className="progress-row">
              <div className="progress-labels">
                <span>Вызовы инструментов</span>
                <span>
                  {currentRun?.metrics.toolCalls ?? 0} /{" "}
                  {activeBudget.maxToolCalls}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${pct(
                      currentRun?.metrics.toolCalls ?? 0,
                      activeBudget.maxToolCalls
                    )}%`,
                  }}
                />
              </div>
            </div>

            <div className="progress-row">
              <div className="progress-labels">
                <span>Поисковые запросы</span>
                <span>
                  {currentRun?.metrics.searchCalls ?? 0} /{" "}
                  {activeBudget.maxSearchCalls}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${pct(
                      currentRun?.metrics.searchCalls ?? 0,
                      activeBudget.maxSearchCalls
                    )}%`,
                  }}
                />
              </div>
            </div>

            <div className="progress-row">
              <div className="progress-labels">
                <span>Прочитано страниц</span>
                <span>
                  {currentRun?.metrics.extractCalls ?? 0} /{" "}
                  {activeBudget.maxPageExtracts}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${pct(
                      currentRun?.metrics.extractCalls ?? 0,
                      activeBudget.maxPageExtracts
                    )}%`,
                  }}
                />
              </div>
            </div>
          </div>

          {/* Реестр реально прочитанных источников */}
          <div className="section-caption">
            Прочитанные источники ({currentSources.length})
          </div>
          <div className="telemetry-box">
            {currentSources.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Страницы появятся здесь только после реального успешного чтения
                текста.
              </div>
            ) : (
              <div className="sources-list" data-testid="sources-registry-list">
                {currentSources.map((src) => (
                  <div key={src.sourceKey} className="source-item">
                    <a
                      href={src.finalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      [{src.sourceKey}] {src.title}
                    </a>
                    <div className="source-sub">
                      {src.charCount} симв.
                      {src.publishedDate ? ` · ${src.publishedDate}` : ""}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Статус защитных ограничений */}
          <div className="section-caption">Активные Guardrails</div>
          <div className="telemetry-box" style={{ fontSize: 12 }}>
            <div>✅ Команды и файлы Pi: отключены</div>
            <div>✅ Сетевая защита SSRF + редиректы: активна</div>
            <div>✅ Изоляция текста страниц: активна</div>
            <div>✅ Проверка ссылок: Вариант Б (разоблачение)</div>
          </div>
        </aside>
      </div>
    </div>
  );
}
