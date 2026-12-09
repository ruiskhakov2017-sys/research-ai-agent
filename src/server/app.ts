/**
 * Локальный HTTP API + SSE сервер исследовательского агента.
 * Слушает только loopback (127.0.0.1), раздаёт статику собранного Веб-Дашборда
 * и транслирует живой ход исследования в браузер через Server-Sent Events.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  type AuthAvailabilitySummary,
  inspectPiAuthAvailability,
} from "../agent/pi-harness.ts";
import {
  ResearchOrchestrator,
  type RoleExecutionDriver,
} from "../agent/research-orchestrator.ts";
import type { DnsLookupFn } from "../security/ssrf-guard.ts";
import {
  type BudgetConfig,
  DEFAULT_BUDGET_CONFIG,
  type ResearchMode,
  type RunEvent,
} from "../shared/types.ts";
import { SqliteStore } from "../storage/sqlite-store.ts";

export interface ResearchServerOptions {
  store: SqliteStore;
  reportsDir: string;
  staticDir?: string;
  host?: string;
  port?: number;
  roleDriver?: RoleExecutionDriver;
  authInspector?: () => Promise<AuthAvailabilitySummary>;
  tavilyApiKey?: string;
  enableSearchFallback?: boolean;
  dnsLookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

export interface ResearchServerHandle {
  server: http.Server;
  orchestrator: ResearchOrchestrator;
  start: () => Promise<number>;
  stop: () => Promise<void>;
  getPort: () => number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown
): void {
  setSecurityHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 64 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON_OBJECT");
  }
  return parsed as Record<string, unknown>;
}

function clampInt(
  val: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function sanitizeBudgetInput(raw: unknown): Partial<BudgetConfig> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    maxDurationMs: clampInt(
      obj.maxDurationMs,
      5_000,
      600_000,
      DEFAULT_BUDGET_CONFIG.maxDurationMs
    ),
    maxToolCalls: clampInt(
      obj.maxToolCalls,
      1,
      50,
      DEFAULT_BUDGET_CONFIG.maxToolCalls
    ),
    maxSearchCalls: clampInt(
      obj.maxSearchCalls,
      1,
      25,
      DEFAULT_BUDGET_CONFIG.maxSearchCalls
    ),
    maxPageExtracts: clampInt(
      obj.maxPageExtracts,
      1,
      25,
      DEFAULT_BUDGET_CONFIG.maxPageExtracts
    ),
    maxDownloadBytes: clampInt(
      obj.maxDownloadBytes,
      10_000,
      10_000_000,
      DEFAULT_BUDGET_CONFIG.maxDownloadBytes
    ),
    maxExtractedChars: clampInt(
      obj.maxExtractedChars,
      500,
      50_000,
      DEFAULT_BUDGET_CONFIG.maxExtractedChars
    ),
  };
}

export function createResearchServer(
  options: ResearchServerOptions
): ResearchServerHandle {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3000;
  const staticDir = options.staticDir
    ? path.resolve(options.staticDir)
    : path.resolve(process.cwd(), "dist", "client");
  const authInspector = options.authInspector ?? inspectPiAuthAvailability;

  type SseListener = (eventName: string, data: unknown) => void;
  const sseSubscribers = new Map<string, Set<SseListener>>();
  const activeSockets = new Set<import("node:net").Socket>();

  const broadcastToRun = (
    runId: string,
    eventName: string,
    data: unknown
  ) => {
    const subs = sseSubscribers.get(runId);
    if (!subs) return;
    for (const fn of subs) {
      fn(eventName, data);
    }
  };

  let orchestrator!: ResearchOrchestrator;

  const handleRunEvent = (event: RunEvent) => {
    const run = options.store.getRun(event.runId);
    const sources = options.store.getRunSources(event.runId);
    const isActive = orchestrator ? orchestrator.isRunActive(event.runId) : false;
    broadcastToRun(event.runId, "update", {
      event,
      run,
      sources,
      isActive,
    });
  };

  orchestrator = new ResearchOrchestrator({
    store: options.store,
    reportsDir: options.reportsDir,
    roleDriver: options.roleDriver,
    tavilyApiKey: options.tavilyApiKey,
    enableSearchFallback: options.enableSearchFallback,
    dnsLookupFn: options.dnsLookupFn,
    fetchFn: options.fetchFn,
    onRunEvent: handleRunEvent,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
      const pathname = parsedUrl.pathname;

      // 1. Статус системы и готовности провайдеров
      if (method === "GET" && pathname === "/api/system/status") {
        const auth = await authInspector();
        const hasTavily = Boolean(
          (options.tavilyApiKey ?? process.env.TAVILY_API_KEY ?? "").trim()
        );
        sendJson(res, 200, {
          ok: true,
          llm: auth,
          searchProvider: hasTavily ? "tavily" : "duckduckgo-fallback",
          defaultBudget: DEFAULT_BUDGET_CONFIG,
        });
        return;
      }

      // 2. Список истории всех запусков (FR08)
      if (method === "GET" && pathname === "/api/runs") {
        const runs = options.store.listRuns(100);
        sendJson(res, 200, { runs });
        return;
      }

      // 3. Запуск нового исследования (FR01)
      if (method === "POST" && pathname === "/api/runs") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          sendJson(
            res,
            msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
            { error: "Некорректный JSON-запрос или превышен размер тела" }
          );
          return;
        }

        const question =
          typeof body.question === "string" ? body.question.trim() : "";
        if (question.length < 5 || question.length > 1500) {
          sendJson(res, 400, {
            error:
              "Исследовательский вопрос должен содержать от 5 до 1500 символов",
          });
          return;
        }

        const mode: ResearchMode =
          body.mode === "fast" ? "fast" : "tribunal";
        const budget = sanitizeBudgetInput(body.budget);
        const runId = `run-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

        const runPromise = orchestrator.runResearch({
          runId,
          question,
          mode,
          budget,
        });

        runPromise
          .then((finalRun) => {
            broadcastToRun(runId, "settled", {
              run: finalRun,
              sources: options.store.getRunSources(runId),
              events: options.store.getRunEvents(runId),
              isActive: false,
            });
          })
          .catch(() => {
            // Ошибки уже перехватываются и сохраняются внутри runResearch
          });

        const initialRun = options.store.getRun(runId);
        sendJson(res, 202, {
          runId,
          run: initialRun,
        });
        return;
      }

      // Маршруты конкретного запуска: /api/runs/:id, /api/runs/:id/stop, /api/runs/:id/stream
      const runMatch = pathname.match(
        /^\/api\/runs\/([A-Za-z0-9_-]+)(?:\/(stop|stream))?$/
      );
      if (runMatch) {
        const runId = runMatch[1];
        const subAction = runMatch[2];

        if (!subAction && method === "GET") {
          const run = options.store.getRun(runId);
          if (!run) {
            sendJson(res, 404, { error: "Исследование не найдено" });
            return;
          }
          sendJson(res, 200, {
            run,
            sources: options.store.getRunSources(runId),
            events: options.store.getRunEvents(runId),
            isActive: orchestrator.isRunActive(runId),
          });
          return;
        }

        if (subAction === "stop" && method === "POST") {
          const stopped = orchestrator.stopRun(
            runId,
            "Остановлено пользователем по кнопке Стоп в веб-дашборде"
          );
          const run = options.store.getRun(runId);
          if (!run) {
            sendJson(res, 404, { error: "Исследование не найдено" });
            return;
          }
          sendJson(res, 200, { stopped, run });
          return;
        }

        if (subAction === "stream" && method === "GET") {
          const run = options.store.getRun(runId);
          if (!run) {
            sendJson(res, 404, { error: "Исследование не найдено" });
            return;
          }

          setSecurityHeaders(res);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });

          const writeSse = (eventName: string, data: unknown) => {
            if (res.writableEnded) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
          };

          writeSse("snapshot", {
            run,
            sources: options.store.getRunSources(runId),
            events: options.store.getRunEvents(runId),
            isActive: orchestrator.isRunActive(runId),
          });

          const listener: SseListener = (evName, payload) => {
            writeSse(evName, payload);
          };

          let set = sseSubscribers.get(runId);
          if (!set) {
            set = new Set();
            sseSubscribers.set(runId, set);
          }
          set.add(listener);

          const heartbeat = setInterval(() => {
            if (!res.writableEnded) {
              res.write(": ping\n\n");
            }
          }, 15_000);

          req.on("close", () => {
            clearInterval(heartbeat);
            const currentSet = sseSubscribers.get(runId);
            currentSet?.delete(listener);
            if (currentSet && currentSet.size === 0) {
              sseSubscribers.delete(runId);
            }
          });
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "API-маршрут не найден" });
        return;
      }

      // Раздача статики собранного React UI из dist/client
      if (method === "GET" || method === "HEAD") {
        const relPath =
          pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const candidatePath = path.resolve(staticDir, relPath);

        // Защита от обхода каталога (Path Traversal)
        if (
          candidatePath !== staticDir &&
          !candidatePath.startsWith(staticDir + path.sep)
        ) {
          sendJson(res, 403, { error: "Доступ запрещён" });
          return;
        }

        let targetFile = candidatePath;
        if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
          targetFile = path.join(staticDir, "index.html");
        }

        if (!fs.existsSync(targetFile)) {
          setSecurityHeaders(res);
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(
            "Клиентский интерфейс ещё не собран. Выполните `npm run build`."
          );
          return;
        }

        const ext = path.extname(targetFile).toLowerCase();
        const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
        setSecurityHeaders(res);
        res.writeHead(200, { "Content-Type": mime });
        if (method === "HEAD") {
          res.end();
          return;
        }
        fs.createReadStream(targetFile).pipe(res);
        return;
      }

      sendJson(res, 405, { error: "Метод не поддерживается" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: "Внутренняя ошибка локального сервера",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      void err;
    }
  });

  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });

  let boundPort = requestedPort;

  return {
    server,
    orchestrator,
    getPort: () => boundPort,
    start: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(requestedPort, host, () => {
          const addr = server.address();
          if (addr && typeof addr === "object") {
            boundPort = addr.port;
          }
          resolve(boundPort);
        });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeSockets) {
          sock.destroy();
        }
        activeSockets.clear();
        server.close(() => resolve());
      }),
  };
}
