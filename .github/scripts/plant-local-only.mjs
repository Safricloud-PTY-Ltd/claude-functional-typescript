// Puts a file at every local-only path under .claude/ in the checkout, the way a maintainer's
// working tree has them (architect memory, locks, territories, settings.local.json), so the
// install smoke test can prove none of them reaches a package or a project.
//   node .github/scripts/plant-local-only.mjs
// CI only: run against a throwaway checkout, never a working tree whose .claude/ is live.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { localOnly } from './payload.mjs';

const MARK = 'planted by the CI install smoke test; must never ship\n';

/**
 * Writes one planted file for a local-only entry, leaving existing files alone.
 *
 * @param root - The checkout.
 * @param entry - A `localOnly` entry. A directory gets `planted-by-ci.md` inside it; a file is
 * written as an empty JSON object, which is valid for settings.local.json.
 * @returns The path written, relative to `root`, or undefined when it already existed.
 */
const plant = (root, entry) => {
  const rel = entry.dir ? `${entry.path}/planted-by-ci.md` : entry.path;
  const abs = join(root, rel);
  if (existsSync(abs)) return undefined;
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, entry.dir ? MARK : '{}\n');
  return rel;
};

const root = process.cwd();
const entries = localOnly(root);
if (entries.length === 0) {
  console.error(
    'plant-local-only: .gitignore names no .claude/ path, so there is nothing to prove',
  );
  process.exit(1);
}
const planted = entries.map((entry) => plant(root, entry)).filter(Boolean);
console.log(`plant-local-only: ${entries.map((e) => e.path).join(', ')}`);
console.log(`  planted ${planted.length} file(s): ${planted.join(', ')}`);
