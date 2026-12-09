import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import type { RoleExecutionDriver } from "../src/agent/research-orchestrator.ts";
import { createResearchServer } from "../src/server/app.ts";
import { SqliteStore } from "../src/storage/sqlite-store.ts";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

describe("Stage 4 — Browser E2E (Playwright Chromium): AC-4-01, AC-4-02, AC-4-03", () => {
  it("проверяет в настоящем браузере 3 темы, панель лимитов, живой запуск Трибунала, кнопку Стоп и сохранение истории после перезапуска сервера", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "research-e2e-s4-"));
    const dbPath = path.join(tmpDir, "research.sqlite");
    const reportsDir = path.join(tmpDir, "reports");
    const staticDir = path.resolve(process.cwd(), "dist", "client");

    assert.equal(
      fs.existsSync(path.join(staticDir, "index.html")),
      true,
      "Сначала должен быть собран фронтенд (`npm run build` -> dist/client/index.html)"
    );

    const mockWebFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.tavily.com")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Kafka Official Docs",
                url: "https://kafka.apache.org/documentation/",
                content: "Kafka streaming retention.",
              },
              {
                title: "RabbitMQ Reliability",
                url: "https://www.rabbitmq.com/docs/reliability",
                content: "Acknowledgements and retries.",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("kafka.apache.org")) {
        return new Response(
          `<html><head><title>Kafka Official Docs</title></head><body><article><h1>Kafka Official Docs</h1><p>Apache Kafka provides durable partitioned event logs for high-throughput streaming pipelines.</p></article></body></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } }
        );
      }
      return new Response(
        `<html><head><title>RabbitMQ Reliability</title></head><body><article><h1>RabbitMQ Reliability</h1><p>RabbitMQ supports consumer acknowledgements, publisher confirms, and dead-letter queues for background task retries.</p></article></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    };

    const e2eRoleDriver: RoleExecutionDriver = async ({
      role,
      userPrompt,
      toolkit,
    }) => {
      const isSlowCancelRun = userPrompt.includes("МЕДЛЕННЫЙ ТЕСТ ОТМЕНЫ");

      if (isSlowCancelRun) {
        await toolkit.extractPage({
          url: "https://kafka.apache.org/documentation/",
        });
        // Ждём сигнала отмены от кнопки «Стоп» в браузере
        await new Promise<void>((resolve) => {
          if (toolkit.signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 10_000);
          toolkit.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        return {
          text: "Прерванный черновик",
          llmCalls: 1,
          inputTokens: 200,
          outputTokens: 60,
          totalTokens: 260,
          tokenUsageAvailable: true,
          modelName: "gpt-5-codex",
          providerName: "openai-codex",
        };
      }

      if (role === "scout") {
        await toolkit.search({
          query: "Kafka architecture official docs",
          reason: "Первичная разведка по архитектуре Kafka",
        });
        await toolkit.extractPage({
          url: "https://kafka.apache.org/documentation/",
        });
        return {
          text: "Разведчик прочитал документацию Kafka [S1](https://kafka.apache.org/documentation/).",
          llmCalls: 2,
          inputTokens: 600,
          outputTokens: 150,
          totalTokens: 750,
          tokenUsageAvailable: true,
          modelName: "gpt-5-codex",
          providerName: "openai-codex",
        };
      }

      if (role === "skeptic") {
        await toolkit.search({
          query: "RabbitMQ retries consumer acks DLQ",
          reason:
            "Проверка Скептика: уточняем гарантии доставки и повторов в RabbitMQ",
        });
        await toolkit.extractPage({
          url: "https://www.rabbitmq.com/docs/reliability",
        });
        return {
          text: "Скептик проверил RabbitMQ [S2](https://www.rabbitmq.com/docs/reliability).",
          llmCalls: 2,
          inputTokens: 750,
          outputTokens: 190,
          totalTokens: 940,
          tokenUsageAvailable: true,
          modelName: "gpt-5-codex",
          providerName: "openai-codex",
        };
      }

      return {
        text: [
          "## 1. Research Question",
          "Сравнить Kafka и RabbitMQ для фоновой обработки видео",
          "",
          "## 2. Summary",
          "Для очередей долгих видео-задач с индивидуальными ретраями удобнее RabbitMQ, а для журналирования потоков событий — Kafka.",
          "",
          "## 3. Research Directions",
          "- Хранение потоков в Kafka",
          "- Подтверждения и повторы в RabbitMQ",
          "",
          "## 4. Findings",
          "- Kafka хранит партиционированный лог событий на диске [Kafka Official Docs](https://kafka.apache.org/documentation/).",
          "- RabbitMQ поддерживает гибкие подтверждения и DLQ для ретраев [RabbitMQ Reliability](https://www.rabbitmq.com/docs/reliability).",
          "",
          "## 5. Sources",
          "1. [Kafka Official Docs](https://kafka.apache.org/documentation/)",
          "2. [RabbitMQ Reliability](https://www.rabbitmq.com/docs/reliability)",
          "",
          "## 6. Limitations",
          "- В рамках теста рассмотрены два официальных документа без нагрузочного стенда.",
        ].join("\n"),
        llmCalls: 1,
        inputTokens: 900,
        outputTokens: 320,
        totalTokens: 1220,
        tokenUsageAvailable: true,
        modelName: "gpt-5-codex",
        providerName: "openai-codex",
      };
    };

    const store1 = new SqliteStore(dbPath);
    const server1 = createResearchServer({
      store: store1,
      reportsDir,
      staticDir,
      port: 0,
      roleDriver: e2eRoleDriver,
      tavilyApiKey: "tvly-e2e-key",
      dnsLookupFn: publicDns,
      fetchFn: mockWebFetch,
      authInspector: async () => ({
        ready: true,
        configuredProviders: ["openai-codex"],
        selectedProvider: "openai-codex",
        selectedModel: "gpt-5-codex",
        usingSubscription: true,
      }),
    });

    const port1 = await server1.start();
    const browser = await chromium.launch({ headless: true });

    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 920 },
      });
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port1}`);

      // 1. Проверяем тёмно-синюю тему по умолчанию и переключение на Светлую и Тёплую
      assert.equal(await page.getAttribute("html", "data-theme"), "navy");

      await page.getByTestId("theme-light").click();
      assert.equal(await page.getAttribute("html", "data-theme"), "light");

      await page.getByTestId("theme-warm").click();
      assert.equal(await page.getAttribute("html", "data-theme"), "warm");

      await page.getByTestId("theme-navy").click();
      assert.equal(await page.getAttribute("html", "data-theme"), "navy");

      // 2. Проверяем видимую панель быстрых настроек лимитов и пресеты
      const limitsPanel = page.getByTestId("limits-panel");
      assert.equal(await limitsPanel.isVisible(), true);

      await page.getByTestId("preset-demo-small").click();
      assert.equal(
        await page.getByTestId("limit-tools-input").inputValue(),
        "2"
      );

      await page.getByTestId("preset-standard").click();
      assert.equal(
        await page.getByTestId("limit-tools-input").inputValue(),
        "16"
      );

      // 3. AC-4-01: Запуск полного исследования в режиме Трибунала
      await page
        .getByTestId("question-input")
        .fill("Сравнить Kafka и RabbitMQ для фоновой обработки видео");
      await page.getByTestId("start-run-btn").click();

      // Ждём появления итогового отчёта и проверяем разделы, ссылки и метрики справа
      const reportCard = page.getByTestId("report-card");
      await reportCard.waitFor({ state: "visible", timeout: 15_000 });

      const reportText = await reportCard.innerText();
      assert.match(reportText, /1\. Research Question/);
      assert.match(reportText, /4\. Findings/);
      assert.match(reportText, /5\. Sources/);
      assert.match(reportText, /6\. Limitations/);

      const verifiedLinksCount = await reportCard
        .locator("a.verified-link")
        .count();
      assert.ok(
        verifiedLinksCount >= 2,
        "В отчёте должны быть кликабельные проверенные ссылки"
      );

      assert.equal(
        await page.getByTestId("metric-llm-calls").innerText(),
        "5"
      );
      assert.equal(
        await page.getByTestId("metric-tokens").innerText(),
        "2910"
      );
      const registryText = await page
        .getByTestId("sources-registry-list")
        .innerText();
      assert.match(registryText, /\[S1\] Kafka Official Docs/);
      assert.match(registryText, /\[S2\] RabbitMQ Reliability/);

      // Сохраним скриншот, если задан путь E2E_SCREENSHOT_PATH
      if (process.env.E2E_SCREENSHOT_PATH) {
        await page.screenshot({
          path: process.env.E2E_SCREENSHOT_PATH,
          fullPage: false,
        });
      }

      // 4. AC-4-02: Нажатие кнопки «Стоп» во время активного исследования
      await page.getByTestId("new-research-btn").click();
      await page
        .getByTestId("question-input")
        .fill("МЕДЛЕННЫЙ ТЕСТ ОТМЕНЫ ИССЛЕДОВАНИЯ КНОПКОЙ СТОП");
      await page.getByTestId("start-run-btn").click();

      const stopBtn = page.getByTestId("stop-run-btn");
      await stopBtn.waitFor({ state: "visible", timeout: 10_000 });
      await stopBtn.click();

      // Ждём перехода бейджа в статус ОСТАНОВЛЕНО
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="run-status-badge"]')
            ?.textContent?.includes("ОСТАНОВЛЕНО"),
        undefined,
        { timeout: 10_000 }
      );

      const cancelledReport = await page.getByTestId("report-card").innerText();
      assert.match(cancelledReport, /6\. Limitations/);

      await context.close();
    } finally {
      await server1.stop();
      store1.close();
    }

    // 5. AC-4-03: Полный перезапуск сервера на том же файле SQLite и проверка сохранённой истории
    const store2 = new SqliteStore(dbPath);
    const server2 = createResearchServer({
      store: store2,
      reportsDir,
      staticDir,
      port: 0,
      roleDriver: e2eRoleDriver,
      dnsLookupFn: publicDns,
      fetchFn: mockWebFetch,
      authInspector: async () => ({
        ready: true,
        configuredProviders: ["openai-codex"],
        selectedProvider: "gpt-5-codex",
        selectedModel: "gpt-5-codex",
        usingSubscription: true,
      }),
    });

    const port2 = await server2.start();
    try {
      const context2 = await browser.newContext({
        viewport: { width: 1440, height: 920 },
      });
      const page2 = await context2.newPage();
      await page2.goto(`http://127.0.0.1:${port2}`);

      const historyButtons = page2
        .getByTestId("history-list")
        .locator("button.history-item");
      await historyButtons.first().waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await historyButtons.count(), 2);

      // Кликаем на завершённое исследование про Kafka и RabbitMQ
      await page2
        .getByTestId("history-list")
        .locator("button.history-item", {
          hasText: "Сравнить Kafka и RabbitMQ",
        })
        .click();

      await page2.getByTestId("report-card").waitFor({ state: "visible" });
      const restoredSources = await page2
        .getByTestId("sources-registry-list")
        .innerText();
      assert.match(restoredSources, /\[S1\] Kafka Official Docs/);
      assert.match(restoredSources, /\[S2\] RabbitMQ Reliability/);

      await context2.close();
    } finally {
      await browser.close();
      await server2.stop();
      store2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
