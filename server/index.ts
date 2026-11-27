import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createProviders } from "./providers";

const config = loadConfig();

let providers;
try {
  providers = createProviders(config);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, "..", "dist", "client");
const app = createApp({ config, providers, staticDir: existsSync(staticDir) ? staticDir : undefined });

app.server.listen(config.port, () => {
  console.log(
    `Deep Voice server on http://localhost:${config.port} ` +
      `(providers: stt=${providers.stt.name}, llm=${providers.llm.name}, tts=${providers.tts.name}${config.mock ? ", MOCK MODE" : ""})`,
  );
  if (!existsSync(staticDir)) console.log("No built client found; use `npm run dev` and open http://localhost:5173");
});

const shutdown = () => {
  app.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
