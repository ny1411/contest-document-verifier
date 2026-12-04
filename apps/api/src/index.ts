import { disconnectDb, ensureBucket, env } from "@verifier/db";
import { buildApiServer } from "./server.js";

async function main(): Promise<void> {
  await ensureBucket();
  const handle = await buildApiServer();
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    handle.logger.info({ signal }, "Shutting down Express API server");
    await handle.close();
    await disconnectDb().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await handle.listen(env.API_PORT, env.API_HOST);
}

void main();
