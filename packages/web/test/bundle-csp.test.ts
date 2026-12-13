import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

const WEB_ROOT = dirname(dirname(Bun.fileURLToPath(import.meta.url)));
const SRC_ROOT = join(WEB_ROOT, "src");

const BARE_SHARED_IMPORT_RE = /from\s+["']@sf6-stats\/shared["']/;

describe("web bundle CSP compliance", () => {
  test("web source files use @sf6-stats/shared subpath imports instead of the barrel", async () => {
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const offenders: string[] = [];

    for await (const relPath of glob.scan({ cwd: SRC_ROOT })) {
      const content = await Bun.file(join(SRC_ROOT, relPath)).text();
      if (BARE_SHARED_IMPORT_RE.test(content)) {
        offenders.push(relPath);
      }
    }

    expect(offenders).toEqual([]);
  });

  test("bundled web app contains no eval, new Function, or Zod JIT eval probes", async () => {
    const result = await Bun.build({
      entrypoints: [join(SRC_ROOT, "main.tsx")],
      target: "browser",
    });

    expect(result.success).toBe(true);
    const jsOutput = result.outputs.find((out) => out.path.endsWith(".js"));
    expect(jsOutput).toBeDefined();

    const bundleText = await jsOutput!.text();
    expect(bundleText).not.toMatch(/\beval\s*\(/);
    expect(bundleText).not.toMatch(/\bnew\s+Function\s*\(/);
    // Catch indirect `const F = Function` while allowing `Function.prototype.toString` / `.bind`
    expect(bundleText).not.toMatch(/=\s*Function\b(?!\s*\.)/);
    expect(bundleText).not.toMatch(/\ballowsEval\b|\bjitless\b/);
  });
});
