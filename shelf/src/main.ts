// Entry point: `bun run src/main.ts` (launchd runs it under `varlock run --`).
import { loadConfig } from "./config.ts";
import { startShelf } from "./server.ts";

const cfg = await loadConfig();
const shelf = startShelf(cfg);
console.log(`shelf: listening on ${shelf.url}, public ${cfg.publicUrl}, data ${cfg.dataDir}`);

let stopping = false;
const stop = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`shelf: ${signal}, stopping`);
  await shelf.stop();
  process.exit(0);
};
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
