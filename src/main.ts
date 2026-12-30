import { PersonalAgent } from "./agent";
import { createHttpKernel } from "./kernel";
import { AgentLifecycle } from "./lifecycle";
import { startAgentServer } from "./server";

async function main(): Promise<void> {
  const origin = process.env.REGENIC_API_ORIGIN?.trim();
  const personalKey = process.env.REGENIC_PERSONAL_API_KEY?.trim();
  const pageSecret = process.env.REGENIC_EXTENSION_PAGE_SECRET?.trim();
  const dataDir = process.env.REGENIC_EXTENSION_DATA_DIR?.trim();
  const port = Number(process.env.PORT ?? "0");
  if (!origin || !personalKey || !pageSecret || !dataDir) {
    throw new Error("REGENIC_API_ORIGIN, REGENIC_PERSONAL_API_KEY, REGENIC_EXTENSION_PAGE_SECRET and REGENIC_EXTENSION_DATA_DIR are required");
  }
  const lifecycle = new AgentLifecycle(() => new PersonalAgent({
    dataDir,
    kernel: createHttpKernel({ origin, personalKey }),
  }));
  // The host kills an app whose /health stays down for a few seconds, so listen before recovery.
  const server = await startAgentServer({
    lifecycle,
    pageSecret,
    port: Number.isInteger(port) ? port : 0,
  });
  console.log(`regenic agent listening on ${server.url}`);
  lifecycle.begin();
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
