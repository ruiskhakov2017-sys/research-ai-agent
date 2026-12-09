import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoleExecutionDriver } from "../src/agent/research-orchestrator.ts";
import { createResearchServer } from "../src/server/app.ts";
import { SqliteStore } from "../src/storage/sqlite-store.ts";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

describe("Stage 4 — Локальный HTTP API + SSE сервер и безопасность маршрутов", () => {
  it("отдаёт статус системы без утечки ключей, валидирует вход POST /api/runs и проводит полный цикл запуска", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "research-api-s4-"));
    const store = new SqliteStore(path.join(tmpDir, "research.sqlite"));
    const reportsDir = path.join(tmpDir, "reports");

    const fastDriver: RoleExecutionDriver = async ({ toolkit }) => {
      await toolkit.extractPage({ url: "https://docs.example.com/guide" });
      return {
        text: [
          "## 1. Research Question",
          "Тест API запуска",
          "## 2. Summary",
          "Краткий вывод [Guide](https://docs.example.com/guide).",
          "## 3. Research Directions",
          "- Проверка API",
          "## 4. Findings",
          "- Факт подтверждён [Guide](https://docs.example.com/guide).",
          "## 5. Sources",
          "1. [Guide](https://docs.example.com/guide)",
          "## 6. Limitations",
          "- Тестовый запуск.",
        ].join("\n"),
        llmCalls: 1,
        inputTokens: 120,
        outputTokens: 80,
        totalTokens: 200,
        tokenUsageAvailable: true,
        modelName: "gpt-5-codex",
        providerName: "openai-codex",
      };
    };

    const mockFetch: typeof fetch = async () =>
      new Response(
        `<html><head><title>Guide</title></head><body><article><p>Detailed technical guide content for API integration verification.</p></article></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );

    const srv = createResearchServer({
      store,
      reportsDir,
      port: 0,
      roleDriver: fastDriver,
      dnsLookupFn: publicDns,
      fetchFn: mockFetch,
      tavilyApiKey: "tvly-secret-should-never-leak",
      authInspector: async () => ({
        ready: true,
        configuredProviders: ["openai-codex"],
        selectedProvider: "openai-codex",
        selectedModel: "gpt-5-codex",
        usingSubscription: true,
      }),
    });

    const port = await srv.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Проверка статуса и отсутствия сырого ключа
      const statusRes = await fetch(`${baseUrl}/api/system/status`);
      assert.equal(statusRes.status, 200);
      const statusText = await statusRes.text();
      assert.equal(
        statusText.includes("tvly-secret-should-never-leak"),
        false,
        "Секретный ключ не должен утекать через /api/system/status"
      );

      // 2. Валидация слишком короткого вопроса
      const badRes = await fetch(`${baseUrl}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "hi" }),
      });
      assert.equal(badRes.status, 400);

      // 3. Запуск исследования и ожидание завершения
      const startRes = await fetch(`${baseUrl}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: "Проверить работу локального HTTP API сервера",
          mode: "fast",
        }),
      });
      assert.equal(startRes.status, 202);
      const { runId } = (await startRes.json()) as { runId: string };
      assert.ok(runId);

      // Ждём завершения запуска
      let completed = false;
      for (let i = 0; i < 40; i++) {
        const checkRes = await fetch(`${baseUrl}/api/runs/${runId}`);
        const detail = (await checkRes.json()) as {
          run: { status: string };
          sources: unknown[];
        };
        if (detail.run.status === "COMPLETED") {
          completed = true;
          assert.equal(detail.sources.length, 1);
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(completed, true);
    } finally {
      await srv.stop();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
