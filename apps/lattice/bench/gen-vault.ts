/**
 * gen-vault.ts — deterministic synthetic Obsidian vault for benchmarks and scale tests.
 *
 * Same shape as the benchmark vaults: PARA-style folder tree with Zipf-skewed
 * folder sizes, YAML frontmatter (title, created, type, block-list tags, flow-list
 * aliases, status, rating, nested source map), Zipf tags over N/8 names, log-normal
 * bodies (median ~220 words) and wikilinks (median ~5; 70% plain, 15% |alias,
 * 15% #heading; 80% by basename, 20% by path; 8% unresolved; 3% shared basenames),
 * and bursty folder-anchored mtimes set with utimes.
 *
 * Seeded xorshift: the same (count, seed) always writes byte-identical files and mtimes.
 * Usage: bun apps/lattice/bench/gen-vault.ts <outDir> [count=3000] [seed=305]
 */
import { mkdir, utimes, writeFile } from "fs/promises";
import { join } from "path";

function xorshift(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const WORDS = (
  "graph note vault link idea system memory signal model atlas map bridge cluster theory " +
  "draft source review insight pattern design method project archive journal daily inbox " +
  "process context network structure decision question answer evidence claim reason value " +
  "change growth habit focus energy time space layer field agent tool data metric"
).split(" ");
const ROOTS = ["Projects", "Areas", "Resources", "Archive", "Journal", "Inbox"];
const TYPES = ["concept", "project", "person", "source", "daily", "meeting", "reference", "idea", "log", "map"];
const STATUSES = ["draft", "active", "done", "archived"];

export interface GeneratedVault {
  dir: string;
  count: number;
  bytes: number;
}

export async function generateVault(dir: string, count: number, seed = 305): Promise<GeneratedVault> {
  const rnd = xorshift(seed * 2654435761 + count);
  const normal = () => {
    const u = Math.max(rnd(), 1e-12), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const logNormal = (median: number, sigma: number) => Math.max(0, Math.round(median * Math.exp(sigma * normal())));
  const zipf = (n: number, s = 1.1) => {
    // Inverse-CDF approximation for a Zipf-like rank in [0, n).
    const r = Math.floor(Math.pow(n + 1, Math.pow(rnd(), s)) - 1);
    return Math.min(n - 1, Math.max(0, r));
  };

  // Folder tree: 1-3 levels under PARA roots, big Journal/Daily and Inbox.
  const folderCount = Math.max(8, Math.round(count / 33));
  const folders: string[] = ["Journal/Daily", "Inbox"];
  while (folders.length < folderCount) {
    const root = ROOTS[Math.floor(rnd() * ROOTS.length)]!;
    const depth = 1 + Math.floor(rnd() * 3);
    let path = root;
    for (let d = 1; d < depth; d++) path += `/${WORDS[Math.floor(rnd() * WORDS.length)]}-${Math.floor(rnd() * 40)}`;
    if (!folders.includes(path)) folders.push(path);
  }
  const tagCount = Math.max(4, Math.round(count / 8));
  const tagNames = Array.from({ length: tagCount }, (_, i) => `${WORDS[i % WORDS.length]}${i >= WORDS.length ? `-${i}` : ""}`);

  // Note identities first, so links can target real basenames and paths.
  const notes: Array<{ folder: string; base: string }> = [];
  const shared: string[] = [];
  for (let i = 0; i < count; i++) {
    const folder = folders[zipf(folders.length, 0.9)]!;
    let base = `${WORDS[i % WORDS.length]} ${WORDS[Math.floor(rnd() * WORDS.length)]} ${i}`;
    if (rnd() < 0.03 && shared.length > 0) base = shared[Math.floor(rnd() * shared.length)]!;
    else if (rnd() < 0.03) shared.push(base);
    notes.push({ folder, base });
  }
  const seen = new Set<string>();
  for (const n of notes) {
    let key = `${n.folder}/${n.base}`;
    while (seen.has(key)) { n.base += "x"; key = `${n.folder}/${n.base}`; }
    seen.add(key);
  }

  const base0 = Date.UTC(2024, 0, 1);
  let bytes = 0;
  await Promise.all(folders.map((f) => mkdir(join(dir, f), { recursive: true })));
  const BATCH = 512;
  for (let start = 0; start < count; start += BATCH) {
    const jobs: Array<Promise<void>> = [];
    for (let i = start; i < Math.min(count, start + BATCH); i++) {
      const n = notes[i]!;
      const tags = new Set<string>();
      const tagN = Math.floor(rnd() * 6);
      for (let t = 0; t < tagN; t++) tags.add(tagNames[Math.min(tagCount - 1, Math.floor(tagCount * rnd() * rnd()))]!);
      const day = Math.floor(rnd() * 700);
      const created = new Date(base0 + day * 86_400_000 + Math.floor(rnd() * 86_400_000));
      const fm = [
        "---",
        `title: ${n.base}`,
        rnd() < 0.7 ? `created: ${created.toISOString().slice(0, 10)}` : null,
        `type: ${TYPES[Math.floor(rnd() * TYPES.length)]}`,
        tags.size > 0 ? `tags:\n${[...tags].map((t) => `  - ${t}`).join("\n")}` : null,
        rnd() < 0.3 ? `aliases: [${n.base.split(" ")[0]}, alt ${i}]` : null,
        `status: ${STATUSES[Math.floor(rnd() * STATUSES.length)]}`,
        `rating: ${1 + Math.floor(rnd() * 5)}`,
        rnd() < 0.4 ? `source:\n  author: Author ${Math.floor(rnd() * 200)}\n  year: ${1990 + Math.floor(rnd() * 35)}` : null,
        "---",
      ].filter((line) => line !== null).join("\n");

      const words = Math.max(5, logNormal(220, 0.8));
      const linkN = logNormal(5, 0.7);
      const parts: string[] = [`# ${n.base}`, ""];
      let line: string[] = [];
      for (let w = 0; w < words; w++) {
        line.push(WORDS[Math.floor(rnd() * WORDS.length)]!);
        if (rnd() < linkN / words) {
          let target: string;
          if (rnd() < 0.08) target = `missing note ${Math.floor(rnd() * 1e6)}`;
          else {
            const t = notes[Math.floor(rnd() * count)]!;
            target = rnd() < 0.8 ? t.base : `${t.folder}/${t.base}`;
          }
          const style = rnd();
          line.push(style < 0.7 ? `[[${target}]]` : style < 0.85 ? `[[${target}|alias]]` : `[[${target}#Section]]`);
        }
        if (line.length >= 14) { parts.push(line.join(" ")); line = []; }
      }
      if (line.length) parts.push(line.join(" "));
      const text = `${fm}\n${parts.join("\n")}\n`;
      bytes += text.length;
      const path = join(dir, n.folder, `${n.base}.md`);
      // Bursty, folder-anchored mtimes.
      const folderAnchor = base0 + (n.folder.length * 7919 % 600) * 86_400_000;
      const mtime = new Date(folderAnchor + Math.floor(rnd() * 3) * 3_600_000 + Math.floor(rnd() * 90) * 86_400_000);
      jobs.push(writeFile(path, text).then(() => utimes(path, mtime, mtime)));
    }
    await Promise.all(jobs);
  }
  return { dir, count, bytes };
}

if (import.meta.main) {
  const [out, countArg, seedArg] = process.argv.slice(2);
  if (!out) {
    console.error("usage: bun bench/gen-vault.ts <outDir> [count] [seed]");
    process.exit(1);
  }
  const t0 = performance.now();
  const v = await generateVault(out, Number(countArg ?? 3000), Number(seedArg ?? 305));
  console.log(`wrote ${v.count} notes (${(v.bytes / 1e6).toFixed(1)} MB) to ${v.dir} in ${(performance.now() - t0).toFixed(0)} ms`);
}
