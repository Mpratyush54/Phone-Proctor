import { startRuntime } from "./runtime.js";

startRuntime().catch((error) => {
  console.error("Control plane startup failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
