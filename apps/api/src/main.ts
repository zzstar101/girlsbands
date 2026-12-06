import { assertProductionSecrets, config } from "@girlsbands/backend/config";
import { closeDb } from "@girlsbands/backend/db";
import { startReadEpochListener, stopReadEpochListener } from "@girlsbands/backend/lib/read-epoch";
import { startHeartbeat } from "@girlsbands/backend/operations/heartbeat";
import { startWorkerWatchdog } from "@girlsbands/backend/operations/watch";
import { buildApp } from "./app.ts";

assertProductionSecrets([
  ["auth", "SESSION_SECRET"],
  ["auth", "IMG_PROXY_SIGN_SECRET"],
]);
// Somebody must be able to sign in to the admin.
if (config.environmentName === "production" && !(config.adminPassword && config.adminPassword.length >= 12) && !process.env.FEISHU_LOGIN_APP_ID) {
  throw new Error("Refusing to start in production: set ADMIN_PASSWORD (at least 12 characters) or configure Feishu sign-in");
}

await startReadEpochListener().catch((error) => {
  console.warn(JSON.stringify({ level: "warn", msg: "read epoch listener unavailable; response cache disabled", error: String(error).slice(0, 300) }));
});
const app = await buildApp();
await app.listen({ port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" });
startHeartbeat(`api:${config.apiPort}`);
startWorkerWatchdog();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await stopReadEpochListener();
  await app.close();
  await closeDb();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
