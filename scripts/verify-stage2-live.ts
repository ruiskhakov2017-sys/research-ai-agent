/**
 * Воспроизводимая проверка Этапа 2 на реальном публичном интернете (п. 5.5.2 ТЗ):
 * 1) выполняет реальный поиск (через Tavily при наличии ключа или через запасной режим без ключа);
 * 2) реально скачивает и очищает открытую публичную веб-страницу;
 * 3) подтверждает регистрацию источника S1 в SourceRegistry.
 */

import { RunBudget } from "../src/security/run-budget.ts";
import { SourceRegistry } from "../src/security/source-validator.ts";
import { executeWebSearch } from "../src/tools/web-search.ts";
import { executeExtractPage } from "../src/tools/extract-page.ts";

async function main() {
  const budget = new RunBudget();
  const registry = new SourceRegistry();

  console.log("1. Запуск реального веб-поиска...");
  const searchRes = await executeWebSearch(
    { query: "Apache Kafka event streaming architecture", maxResults: 3 },
    { budget }
  );
  console.log(
    `   Статус поиска: ${searchRes.status} (провайдер: ${searchRes.provider}, найдено: ${searchRes.results.length})`
  );
  if (searchRes.results[0]) {
    console.log(`   Первый результат: ${searchRes.results[0].title} -> ${searchRes.results[0].url}`);
  }

  const targetUrl = "https://nats.io/about/";
  console.log(`\n2. Реальное чтение открытой веб-страницы: ${targetUrl}`);
  const extractRes = await executeExtractPage(
    { url: targetUrl },
    { budget, registry }
  );

  if (extractRes.status !== "ok") {
    console.error("Ошибка чтения страницы:", extractRes);
    process.exit(1);
  }

  console.log(`   Статус чтения: ${extractRes.status}`);
  console.log(`   Источник зарегистрирован как: ${extractRes.sourceId}`);
  console.log(`   Заголовок: ${extractRes.title}`);
  console.log(`   Длина очищенного текста: ${extractRes.charCount} символов`);
  console.log(`   Фрагмент текста: ${(extractRes.content ?? "").slice(0, 180)}...`);
  console.log(
    `   Проверка в SourceRegistry: isVerifiedUrl=${registry.isVerifiedUrl(targetUrl)}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
