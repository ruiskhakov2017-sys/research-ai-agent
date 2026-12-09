/**
 * Точка запуска локального веб-приложения Research AI Agent.
 */

import fs from "node:fs";
import path from "node:path";
import { SqliteStore } from "../storage/sqlite-store.ts";
import { createResearchServer } from "./app.ts";

function loadDotEnvIfExists(): void {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

async function main() {
  loadDotEnvIfExists();

  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT || 3000);
  const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR || "./data");
  const dbPath = path.join(dataDir, "research.sqlite");
  const reportsDir = path.join(dataDir, "reports");

  const store = new SqliteStore(dbPath);
  const handle = createResearchServer({
    store,
    reportsDir,
    host,
    port,
  });

  const actualPort = await handle.start();
  console.log(
    `\n🚀 Research AI Agent Dashboard запущен локально: http://${host}:${actualPort}\n`
  );

  const shutdown = async () => {
    console.log("\nЗавершение работы локального сервера...");
    await handle.stop();
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Ошибка старта сервера:", err);
  process.exit(1);
});
