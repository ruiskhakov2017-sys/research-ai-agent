import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RunBudget } from "../src/security/run-budget.ts";
import { SourceRegistry } from "../src/security/source-validator.ts";
import { executeWebSearch } from "../src/tools/web-search.ts";
import { executeExtractPage } from "../src/tools/extract-page.ts";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

describe("Stage 2 — AC-2-01: Tool 1 (web_search) валидация, ретраи и запасной режим", () => {
  it("отклоняет слишком короткий или слишком длинный поисковый запрос без траты бюджета", async () => {
    const budget = new RunBudget();
    const shortRes = await executeWebSearch({ query: "ab" }, { budget });
    assert.equal(shortRes.status, "error");
    assert.equal(shortRes.errorCode, "VALIDATION_ERROR");

    const longRes = await executeWebSearch(
      { query: "x".repeat(305) },
      { budget }
    );
    assert.equal(longRes.status, "error");
    assert.equal(longRes.errorCode, "VALIDATION_ERROR");
    assert.equal(budget.getSnapshot().searchCalls, 0);
  });

  it("выполняет успешный поиск через Tavily и корректно повторяет запрос после временной ошибки 429", async () => {
    const budget = new RunBudget();
    let calls = 0;

    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("Rate limit", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Apache Kafka Official Docs",
              url: "https://kafka.apache.org/documentation/",
              content: "Kafka is an open-source distributed event streaming platform.",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const res = await executeWebSearch(
      { query: "Kafka vs RabbitMQ", maxResults: 3 },
      {
        budget,
        tavilyApiKey: "tvly-test-key-12345678",
        retryDelayMs: 5,
        fetchFn: mockFetch,
      }
    );

    assert.equal(res.status, "ok");
    assert.equal(res.provider, "tavily");
    assert.equal(res.retryCount, 1);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].url, "https://kafka.apache.org/documentation/");
  });

  it("не делает лишних повторов при фатальной ошибке авторизации 401", async () => {
    const budget = new RunBudget();
    let calls = 0;

    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return new Response("Unauthorized", { status: 401 });
    };

    const res = await executeWebSearch(
      { query: "NATS JetStream durability" },
      {
        budget,
        tavilyApiKey: "tvly-invalid-key-0000",
        retryDelayMs: 5,
        fetchFn: mockFetch,
      }
    );

    assert.equal(res.status, "error");
    assert.equal(res.errorCode, "AUTH_ERROR");
    assert.equal(calls, 1, "При 401 повторных попыток быть не должно");
  });

  it("автоматически переключается на запасной поиск без ключа, если TAVILY_API_KEY не задан", async () => {
    const budget = new RunBudget();

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("duckduckgo.com")) {
        const html = `
          <html><body>
            <div class="result">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnats.io%2Fabout%2F">About NATS</a>
              <a class="result__snippet">Cloud native messaging system.</a>
            </div>
          </body></html>
        `;
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await executeWebSearch(
      { query: "NATS messaging architecture" },
      {
        budget,
        tavilyApiKey: "",
        enableFallback: true,
        fetchFn: mockFetch,
      }
    );

    assert.equal(res.status, "ok");
    assert.equal(res.provider, "duckduckgo-fallback");
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].url, "https://nats.io/about/");
    assert.equal(res.results[0].title, "About NATS");
  });
});

describe("Stage 2 — AC-2-02: Tool 2 (extract_page) защита от SSRF-редиректов, перевеса и бинарных файлов", () => {
  it("блокирует HTTP-редирект с разрешённого публичного сайта на внутренний адрес 127.0.0.1", async () => {
    const budget = new RunBudget();
    const registry = new SourceRegistry();
    let localServerTouched = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://public-blog.example/post") {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1:8080/internal-secrets" },
        });
      }
      if (url.includes("127.0.0.1")) {
        localServerTouched = true;
      }
      return new Response("Secret", { status: 200 });
    };

    const res = await executeExtractPage(
      { url: "https://public-blog.example/post" },
      { budget, registry, dnsLookupFn: publicDns, fetchFn: mockFetch }
    );

    assert.equal(res.status, "blocked");
    assert.equal(res.errorCode, "SSRF_BLOCKED");
    assert.equal(
      localServerTouched,
      false,
      "Запрос на внутренний адрес после редиректа не должен отправляться"
    );
    assert.equal(registry.listSources().length, 0);
  });

  it("обрывает загрузку страницы при превышении лимита байтов и отклоняет бинарные файлы", async () => {
    const budget = new RunBudget({ maxDownloadBytes: 500 });
    const registry = new SourceRegistry();

    const binaryFetch: typeof fetch = async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });

    const binRes = await executeExtractPage(
      { url: "https://files.example.com/whitepaper.pdf" },
      { budget, registry, dnsLookupFn: publicDns, fetchFn: binaryFetch }
    );
    assert.equal(binRes.status, "error");
    assert.equal(binRes.errorCode, "UNSUPPORTED_CONTENT_TYPE");

    // Потоковый ответ размером 1200 байт при лимите 500 байт
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(300)));
        controller.enqueue(new TextEncoder().encode("b".repeat(900)));
        controller.close();
      },
    });

    const bigFetch: typeof fetch = async () =>
      new Response(oversizedStream, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });

    const bigRes = await executeExtractPage(
      { url: "https://heavy.example.com/huge-page" },
      { budget, registry, dnsLookupFn: publicDns, fetchFn: bigFetch }
    );
    assert.equal(bigRes.status, "error");
    assert.equal(bigRes.errorCode, "DOWNLOAD_SIZE_LIMIT");
    assert.equal(registry.listSources().length, 0);
  });
});

describe("Stage 2 — AC-2-03: Tool 2 (extract_page) очистка статьи Readability и регистрация в SourceRegistry", () => {
  it("извлекает чистый текст и заголовок из HTML, регистрирует источник S1 и не регистрирует 404 страницы", async () => {
    const budget = new RunBudget({ maxExtractedChars: 200 });
    const registry = new SourceRegistry();

    const htmlArticle = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>RabbitMQ Reliability Guide</title>
          <meta property="article:published_time" content="2026-05-10" />
          <style>.ads { display: block; }</style>
          <script>window.stealEverything();</script>
        </head>
        <body>
          <nav>Home | Pricing | Login</nav>
          <main>
            <article>
              <h1>RabbitMQ Reliability Guide</h1>
              <p>Publisher confirms and consumer acknowledgements are essential mechanisms in RabbitMQ to guarantee safe message handling across distributed worker nodes.</p>
              <p>Dead-letter exchanges capture rejected or expired messages cleanly so teams can inspect failures without blocking queues.</p>
            </article>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("missing")) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(htmlArticle, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    };

    // 1. Ошибка 404 не должна регистрировать источник
    const failRes = await executeExtractPage(
      { url: "https://docs.example.com/missing" },
      { budget, registry, dnsLookupFn: publicDns, fetchFn: mockFetch }
    );
    assert.equal(failRes.status, "error");
    assert.equal(failRes.errorCode, "HTTP_ERROR");
    assert.equal(registry.listSources().length, 0);

    // 2. Успешное чтение регистрирует S1, чистит скрипты и обрезает до 200 символов
    const okRes = await executeExtractPage(
      { url: "https://docs.example.com/rabbitmq-reliability" },
      { budget, registry, dnsLookupFn: publicDns, fetchFn: mockFetch }
    );
    assert.equal(okRes.status, "ok");
    assert.equal(okRes.sourceId, "S1");
    assert.equal(okRes.publishedDate, "2026-05-10");
    assert.equal(okRes.truncated, true);
    assert.ok(okRes.content && okRes.content.length <= 200);
    assert.equal(okRes.content.includes("stealEverything"), false);
    assert.match(okRes.wrappedForModel ?? "", /<untrusted_web_content source_id="S1"/);

    assert.equal(registry.listSources().length, 1);
    assert.equal(
      registry.isVerifiedUrl("https://docs.example.com/rabbitmq-reliability"),
      true
    );
  });
});
