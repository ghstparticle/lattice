import { expect, test } from "bun:test";
import * as client from "../src/frontend/api-client";
import { isApiMetaResponse, ROUTES } from "../src/shared/wire";

const META = {
  vaultName: "v", nodeCount: 1, edgeCount: 0, edgeTypes: [], topTags: [], topFolders: [],
  lastReload: 0, enrichmentVersion: 1, lastEnrichmentAt: 0, enrichmentCommunityCount: 0,
};

function scripted(responses: Response[]): { fetchImpl: typeof fetch; calls: () => number } {
  let i = 0;
  const fetchImpl = (async () => responses[Math.min(i++, responses.length - 1)]!) as unknown as typeof fetch;
  return { fetchImpl, calls: () => i };
}

test("fetchValidated waits out a cold-start 503 (Retry-After) and returns the typed payload", async () => {
  const waits: number[] = [];
  const { fetchImpl, calls } = scripted([
    new Response("Graph is still loading", { status: 503, headers: { "Retry-After": "1" } }),
    new Response("Graph is still loading", { status: 503, headers: { "Retry-After": "2" } }),
    Response.json(META),
  ]);
  const meta = await client.fetchValidated(ROUTES.meta, isApiMetaResponse, {
    retry503: true, fetchImpl, sleep: async (ms) => { waits.push(ms); },
  });
  expect(meta.nodeCount).toBe(1);
  expect(calls()).toBe(3);
  expect(waits).toEqual([1000, 2000]);
});

test("fetchValidated rejects drifted JSON and non-2xx answers with ApiError, and 503 retries are bounded", async () => {
  await expect(client.fetchValidated(ROUTES.meta, isApiMetaResponse, { fetchImpl: scripted([Response.json({ bad: true })]).fetchImpl }))
    .rejects.toBeInstanceOf(client.ApiError);
  await expect(client.fetchValidated(ROUTES.meta, isApiMetaResponse, { fetchImpl: scripted([new Response("no", { status: 500 })]).fetchImpl }))
    .rejects.toBeInstanceOf(client.ApiError);
  const always503 = scripted([new Response("loading", { status: 503 })]);
  await expect(client.fetchOk(ROUTES.meta, { retry503: true, fetchImpl: always503.fetchImpl, sleep: async () => {} }))
    .rejects.toBeInstanceOf(client.ApiError);
  expect(always503.calls()).toBe(client.MAX_503_RETRIES + 1);
  // Without retry503 a 503 is an immediate error.
  const once = scripted([new Response("loading", { status: 503 })]);
  await expect(client.fetchOk(ROUTES.meta, { fetchImpl: once.fetchImpl })).rejects.toBeInstanceOf(client.ApiError);
  expect(once.calls()).toBe(1);
});
