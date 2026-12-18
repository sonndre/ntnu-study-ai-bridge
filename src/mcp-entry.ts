import { openStudyApp, startAutomaticSync } from "./app.js";
import { serveStudyMcp } from "./mcp.js";

async function main(): Promise<void> {
  const app = await openStudyApp({ quiet: true });
  let stopAutomaticSync: () => void = () => undefined;
  let monitoringStarted = false;
  serveStudyMcp(app, () => {
    if (monitoringStarted) return;
    monitoringStarted = true;
    stopAutomaticSync = startAutomaticSync(app);
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stopAutomaticSync();
    app.close();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdin.once("end", close);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`NTNU Study AI Bridge could not start:\n${message}\n`);
  process.exitCode = 1;
});
