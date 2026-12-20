import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

const WORKER_ROOT = dirname(dirname(Bun.fileURLToPath(import.meta.url)));
const WORKER_SRC_ROOT = join(WORKER_ROOT, "src");

const DISALLOWED_WORKERD_PATTERNS: readonly RegExp[] = [
  // Static import / export ... from (including `import type` and multiline clauses)
  /\b(?:import|export)\s+(?:type\s+)?(?:[^;"']*?\s+from\s+)?["']((?:node|bun):[^"']+)["']/g,
  // Dynamic import("node:..." | "bun:...")
  /\bimport\s*\(\s*["']((?:node|bun):[^"']+)["']\s*\)/g,
  // CommonJS require("node:..." | "bun:...")
  /\brequire\s*\(\s*["']((?:node|bun):[^"']+)["']\s*\)/g,
];

function findDisallowedWorkerdImports(source: string): string[] {
  const found = new Set<string>();
  for (const pattern of DISALLOWED_WORKERD_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        found.add(specifier);
      }
    }
  }
  return [...found].sort();
}

describe("Cloudflare workerd runtime invariants", () => {
  test("findDisallowedWorkerdImports flags node:* and bun:* imports across forms", () => {
    const sample = [
      'import fs from "node:fs";',
      'import { Database } from "bun:sqlite";',
      'import type { PathLike } from "node:fs";',
      'export * from "node:path";',
      'import "node:buffer";',
      'const cryptoMod = await import("node:crypto");',
      'const ffi = require("bun:ffi");',
      'import { z } from "zod";',
      'import { computeEloDelta } from "@sf6-stats/shared/elo";',
    ].join("\n");

    expect(findDisallowedWorkerdImports(sample)).toEqual([
      "bun:ffi",
      "bun:sqlite",
      "node:buffer",
      "node:crypto",
      "node:fs",
      "node:path",
    ]);
  });

  test("findDisallowedWorkerdImports allows Web Standard and workspace imports", () => {
    const sample = [
      'import { z } from "zod";',
      'import { resolvePhaseForTimestamp } from "@sf6-stats/shared/phases";',
      'import { handleIngest } from "./ingest";',
      'const digest = await crypto.subtle.digest("SHA-256", new Uint8Array());',
      'const doc = \'example from "node:fs"\';',
    ].join("\n");

    expect(findDisallowedWorkerdImports(sample)).toEqual([]);
  });

  test("findDisallowedWorkerdImports detects multiline static imports", () => {
    const sample = [
      "import {",
      "  readFileSync,",
      '} from "node:fs";',
    ].join("\n");

    expect(findDisallowedWorkerdImports(sample)).toEqual(["node:fs"]);
  });

  test("packages/worker/src (excluding src/scripts/**) contains no node:* or bun:* imports", async () => {
    const glob = new Bun.Glob("**/*.ts");
    const offenders: Array<{ file: string; imports: string[] }> = [];
    let scannedCount = 0;

    for await (const rawRelPath of glob.scan({ cwd: WORKER_SRC_ROOT })) {
      const relPath = rawRelPath.replaceAll("\\", "/");
      if (relPath.startsWith("scripts/")) {
        continue;
      }
      scannedCount += 1;
      const content = await Bun.file(join(WORKER_SRC_ROOT, rawRelPath)).text();
      const disallowed = findDisallowedWorkerdImports(content);
      if (disallowed.length > 0) {
        offenders.push({ file: relPath, imports: disallowed });
      }
    }

    expect(scannedCount).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
