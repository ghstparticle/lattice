/**
 * parse-worker.ts — Bun Worker entry for sharded vault parsing (see parser.ts
 * `parseVault`). Receives `{ realVaultRoot, paths }`, replies `{ notes }` or `{ error }`.
 */
import { parseFiles } from "./parser";

declare const self: Worker;

self.onmessage = async (event: MessageEvent<{ realVaultRoot: string; paths: string[] }>) => {
  try {
    const notes = await parseFiles(event.data.realVaultRoot, event.data.paths);
    self.postMessage({ notes });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
