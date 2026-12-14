import {
  DEFAULT_SETTINGS,
  EARLY_STOP_MIN_ORDER,
  buildMatricesFromTyped,
  inferSettings,
  iterate,
} from "./forceatlas3";
import type { FA3WorkerIncoming, FA3WorkerOutgoing } from "../shared/wire";

type IncomingMessage = FA3WorkerIncoming;

const NODE_X = 0;
const NODE_Y = 1;
const NODE_DX = 2;
const NODE_DY = 3;
const NODE_OLD_DX = 4;
const NODE_OLD_DY = 5;
const NODE_FIXED = 9;
const PPN = 10;
const ITERATIONS_PER_TICK = 4;
const STABLE_TICKS_REQUIRED = 6;
// Energy ratio threshold (swing/traction). Tighter is harder to reach.
// Tuned for small interactive subgraphs (~5-200 nodes).
const ENERGY_THRESHOLD = 0.05;
// Displacement early stop: mean per-node movement over one tick, relative to the layout's
// bounding-box diagonal. Large graphs rarely meet the energy ratio but stop moving
// visibly long before the iteration cap.
const DISPLACEMENT_THRESHOLD = 2e-4;
const DISPLACEMENT_TICKS_REQUIRED = 4;
// Hard cap on iterations to prevent infinite loops on pathological graphs.
const MAX_ITERATIONS = 800;

let nodeMatrix: Float32Array | null = null;
let edgeMatrix: Float32Array | null = null;
let iteration = 0;
let stableTicks = 0;
let stillTicks = 0;
let running = false;
let tickScheduled = false;
let headless = false;
let previous: Float32Array | null = null;

const settings = {
  ...DEFAULT_SETTINGS,
  ...inferSettings(1),
};

function computeEnergy(matrix: Float32Array): number {
  let swing = 0;
  let traction = 0;
  let count = 0;
  for (let i = 0; i < matrix.length; i += PPN) {
    const dx = matrix[i + NODE_DX];
    const dy = matrix[i + NODE_DY];
    const oldDx = matrix[i + NODE_OLD_DX];
    const oldDy = matrix[i + NODE_OLD_DY];
    swing += Math.hypot(oldDx - dx, oldDy - dy);
    traction += Math.hypot(oldDx + dx, oldDy + dy) / 2;
    count++;
  }
  if (!count) return 0;
  return swing / Math.max(traction, 1e-6);
}

/** Mean node displacement since the last tick, as a fraction of the bounding-box diagonal. */
function relativeDisplacement(matrix: Float32Array): number {
  const count = matrix.length / PPN;
  if (count === 0) return 0;
  if (!previous || previous.length !== count * 2) {
    previous = new Float32Array(count * 2);
    for (let i = 0, p = 0; i < matrix.length; i += PPN, p += 2) {
      previous[p] = matrix[i + NODE_X];
      previous[p + 1] = matrix[i + NODE_Y];
    }
    return Infinity;
  }
  let moved = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0, p = 0; i < matrix.length; i += PPN, p += 2) {
    const x = matrix[i + NODE_X];
    const y = matrix[i + NODE_Y];
    moved += Math.hypot(x - previous[p], y - previous[p + 1]);
    previous[p] = x;
    previous[p + 1] = y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const diagonal = Math.hypot(maxX - minX, maxY - minY) || 1;
  return moved / count / diagonal;
}

function emitPositions(energy: number, settled: boolean, capped = false): void {
  if (!nodeMatrix) return;
  const positions = new Float32Array((nodeMatrix.length / PPN) * 2);
  for (let i = 0, p = 0; i < nodeMatrix.length; i += PPN, p += 2) {
    positions[p] = nodeMatrix[i + NODE_X];
    positions[p + 1] = nodeMatrix[i + NODE_Y];
  }
  const message: FA3WorkerOutgoing = { type: "positions", positions, settled, energy, capped, iterations: iteration };
  postMessage(message, { transfer: [positions.buffer] });
}

function scheduleTick(): void {
  // Guard against overlapping ticks — sync/reheat during an active loop
  // would otherwise stack setTimeout callbacks and run layout multiple times per frame.
  if (!running || tickScheduled) return;
  tickScheduled = true;
  setTimeout(runTick, 0);
}

function runTick(): void {
  tickScheduled = false;
  if (!running || !nodeMatrix || !edgeMatrix) return;

  for (let tick = 0; tick < ITERATIONS_PER_TICK; tick++) {
    iterate(settings, nodeMatrix, edgeMatrix, iteration++);
  }

  const energy = computeEnergy(nodeMatrix);
  if (energy < ENERGY_THRESHOLD) stableTicks++;
  else stableTicks = 0;
  // Displacement stop applies to large graphs only, so small interactive subgraphs keep
  // the original energy-based behavior.
  if (nodeMatrix.length / PPN > EARLY_STOP_MIN_ORDER && relativeDisplacement(nodeMatrix) < DISPLACEMENT_THRESHOLD) stillTicks++;
  else stillTicks = 0;

  // Settle on threshold OR hard iteration cap
  const converged = stableTicks >= STABLE_TICKS_REQUIRED || stillTicks >= DISPLACEMENT_TICKS_REQUIRED;
  const capped = iteration >= MAX_ITERATIONS;
  const settled = converged || capped;
  if (!headless || settled) emitPositions(energy, settled, capped && !converged);

  if (settled) {
    running = false;
    return;
  }

  scheduleTick();
}

function reheat(): void {
  if (!nodeMatrix) return;
  stableTicks = 0;
  stillTicks = 0;
  running = true;
  scheduleTick();
}

self.onmessage = (event: MessageEvent<IncomingMessage>) => {
  const message = event.data;

  if (message.type === "init-typed") {
    const matrices = buildMatricesFromTyped(message.positions, message.sizes, message.fixed, message.edges);
    nodeMatrix = matrices.nodes;
    edgeMatrix = matrices.edges;
    iteration = 0;
    stableTicks = 0;
    stillTicks = 0;
    previous = null;
    headless = message.headless === true;
    Object.assign(settings, inferSettings(message.sizes.length));
    running = true;
    scheduleTick();
    return;
  }

  if (message.type === "sync") {
    if (!nodeMatrix) return;
    for (const update of message.updates) {
      const base = update.index * PPN;
      if (update.x !== undefined) nodeMatrix[base + NODE_X] = update.x;
      if (update.y !== undefined) nodeMatrix[base + NODE_Y] = update.y;
      if (update.fixed !== undefined) nodeMatrix[base + NODE_FIXED] = update.fixed ? 1 : 0;
    }
    reheat();
    return;
  }

  if (message.type === "reheat") {
    reheat();
  }
};
