import { buildApp } from "./app.js";

const port = Number(process.env["PITIMER_PORT"] || process.env["PORT"] || 3403);
const host = process.env["PITIMER_HOST"] || "0.0.0.0";

const app = buildApp();

async function start(): Promise<void> {
  try {
    await app.listen({ port, host });
    console.log(`PiTimer service listening on http://${host}:${port}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

void start();
