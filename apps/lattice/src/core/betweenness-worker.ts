/**
 * betweenness-worker.ts — Bun Worker for off-thread graph enrichment.
 *
 * Jobs (all buffers are SharedArrayBuffer-backed typed arrays, so nothing is copied):
 * - "brandes": claim lanes from a shared Atomics counter and run `brandesLane` for each
 *   (see betweenness.ts `betweennessParallel`).
 * - "spectral": eigenvector centrality and HITS, written into shared output arrays.
 * Replies `{ ok: true }` or `{ ok: false, error }`.
 */
import { brandesLane, laneScratch, LANE_STATS, type BrandesJob, type LaneBuffers, type SpectralJob, type WorkerJob } from "./betweenness";
import { eigenvectorCentrality } from "./eigenvector";
import { hits } from "./hits";
import { buildUndirectedCSR } from "./csr";

declare const self: Worker;


function runBrandes(job: BrandesJob): void {
  const { buffers, sources, lanes, counter } = job;
  const n = buffers.n;
  const scratch = laneScratch(n);
  for (;;) {
    const lane = Atomics.add(counter, 0, 1);
    if (lane >= lanes) return;
    const mine: number[] = [];
    for (let j = lane; j < sources.length; j += lanes) mine.push(sources[j]!);
    const view: LaneBuffers = {
      ...buffers,
      bet: buffers.bet.subarray(lane * n, (lane + 1) * n),
      pivotDistSum: buffers.pivotDistSum ? buffers.pivotDistSum.subarray(lane * n, (lane + 1) * n) : null,
      pivotReach: buffers.pivotReach ? buffers.pivotReach.subarray(lane * n, (lane + 1) * n) : null,
    };
    brandesLane(view, mine, scratch, lane * LANE_STATS);
  }
}

function runSpectral(job: SpectralJob): void {
  job.eigenvector.set(eigenvectorCentrality(job.n, job.undirected));
  const ht = hits(job.n, job.wikilinks ?? job.undirected);
  job.hubs.set(ht.hubs);
  job.authorities.set(ht.authorities);
}

/**
 * JIT-warm the kernel on a small ring-with-chords graph so the first real job runs
 * optimized code. Every array is SharedArrayBuffer-backed, exactly like real jobs:
 * warming on plain typed arrays specializes the JIT for the wrong array kind and made
 * the first real job ~4x slower.
 */
function warm(): void {
  const n = 600;
  const edges: Array<{ source: number; target: number }> = [];
  for (let i = 0; i < n; i++) {
    edges.push({ source: i, target: (i + 1) % n }, { source: i, target: (i * 7 + 3) % n });
  }
  const g = buildUndirectedCSR(n, edges);
  const sharedOf = <T extends Int32Array | Float64Array>(Ctor: { new(b: SharedArrayBuffer): T; BYTES_PER_ELEMENT: number }, length: number): T =>
    new Ctor(new SharedArrayBuffer(length * Ctor.BYTES_PER_ELEMENT));
  const offsets = sharedOf(Int32Array, g.offsets.length);
  offsets.set(g.offsets);
  const neighbors = sharedOf(Int32Array, g.neighbors.length);
  neighbors.set(g.neighbors);
  const buffers: LaneBuffers = {
    n, offsets, neighbors, bet: sharedOf(Float64Array, n), closeness: sharedOf(Float64Array, n),
    harmonic: sharedOf(Float64Array, n), eccentricity: sharedOf(Int32Array, n), pivotDistSum: null,
    pivotReach: null, stats: sharedOf(Float64Array, LANE_STATS),
  };
  const sources: number[] = [];
  for (let i = 0; i < n; i += 3) sources.push(i);
  const scratch = laneScratch(n);
  brandesLane(buffers, sources, scratch, 0);
  brandesLane({ ...buffers, pivotDistSum: sharedOf(Float64Array, n), pivotReach: sharedOf(Float64Array, n) }, sources, scratch, 0);
}

self.onmessage = (event: MessageEvent<WorkerJob>) => {
  try {
    if (event.data.kind === "brandes") runBrandes(event.data);
    else if (event.data.kind === "spectral") runSpectral(event.data);
    else warm();
    self.postMessage({ ok: true });
  } catch (error) {
    self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
