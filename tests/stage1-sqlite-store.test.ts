import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_BUDGET_CONFIG } from "../src/shared/types.ts";
import { SqliteStore } from "../src/storage/sqlite-store.ts";

describe("Stage 1 — AC-1-04: SqliteStore & LogRedactor (сохранность истории и скрытие секретов)", () => {
  it("сохраняет исследование, источники и события на диск, редактирует секреты и читает данные после перезапуска", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "research-agent-s1-"));
    const dbPath = path.join(tmpDir, "research.sqlite");

    try {
      const store1 = new SqliteStore(dbPath);
      store1.createRun({
        id: "run-001",
        question: "Сравнить Kafka, RabbitMQ и NATS",
        mode: "tribunal",
        modelName: "gpt-5-codex",
        providerName: "openai-codex",
        budget: DEFAULT_BUDGET_CONFIG,
        startedAt: "2026-12-08T13:00:00.000Z",
      });

      store1.addSource("run-001", {
        sourceKey: "S1",
        requestedUrl: "https://nats.io/about/",
        finalUrl: "https://nats.io/about/",
        normalizedUrl: "https://nats.io/about",
        title: "About NATS",
        publishedDate: null,
        charCount: 3420,
        excerpt: "NATS is a connective technology built for the ever increasingly hyper-connected world.",
        fetchedAt: "2026-12-08T13:00:05.000Z",
      });

      // Намеренно пытаемся записать секретные ключи в сообщение и payload
      store1.appendEvent({
        runId: "run-001",
        role: "system",
        eventType: "provider_error",
        message:
          "Auth error with key sk-proj-SuperSecretKey1234567890abcdef and tvly-dev-MyTavilySecret998877 and api_key=RawQuerySecret111",
        payload: {
          authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretPayload",
          apiKey: "sk-live-AnotherRawKey999999",
          safeField: "retry_scheduled",
        },
      });

      store1.completeRun("run-001", {
        status: "COMPLETED",
        stopReason: "finished_normally",
        reportMarkdown: "## 1. Research Question\nСравнить Kafka, RabbitMQ и NATS",
        finishedAt: "2026-12-08T13:00:45.000Z",
        durationMs: 45_000,
        metrics: {
          llmCalls: 4,
          toolCalls: 6,
          searchCalls: 2,
          extractCalls: 4,
          errorCount: 1,
          retryCount: 1,
          inputTokens: 8200,
          outputTokens: 1900,
          totalTokens: 10100,
          tokenUsageAvailable: true,
        },
      });

      // Полностью закрываем соединение (имитация выхода из приложения)
      store1.close();

      // Открываем базу заново новым экземпляром
      const store2 = new SqliteStore(dbPath);
      const loadedRun = store2.getRun("run-001");
      assert.ok(loadedRun, "Запуск должен восстановиться после переоткрытия БД");
      assert.equal(loadedRun.status, "COMPLETED");
      assert.equal(loadedRun.mode, "tribunal");
      assert.equal(loadedRun.metrics.totalTokens, 10100);
      assert.equal(loadedRun.metrics.extractCalls, 4);

      const sources = store2.getRunSources("run-001");
      assert.equal(sources.length, 1);
      assert.equal(sources[0].sourceKey, "S1");
      assert.equal(sources[0].title, "About NATS");

      const events = store2.getRunEvents("run-001");
      assert.equal(events.length, 1);
      assert.equal(events[0].seq, 1);

      // Проверяем, что ни один секрет не сохранился в открытом виде
      const serializedEvent = JSON.stringify(events[0]);
      for (const forbiddenSecret of [
        "SuperSecretKey1234567890abcdef",
        "MyTavilySecret998877",
        "RawQuerySecret111",
        "secretPayload",
        "AnotherRawKey999999",
      ]) {
        assert.equal(
          serializedEvent.includes(forbiddenSecret),
          false,
          `Секрет не должен присутствовать в журнале: ${forbiddenSecret}`
        );
      }
      assert.equal(
        (events[0].payload as Record<string, unknown>)?.safeField,
        "retry_scheduled"
      );

      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
