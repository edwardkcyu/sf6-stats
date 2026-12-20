import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = Bun.fileURLToPath(new URL("../../../", import.meta.url));
const BANNED_LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;
const BANNED_DEPENDENCIES = ["better-sqlite3", "express"] as const;
const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

type PackageManifest = {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const FORBIDDEN_CROSS_PKG_PATTERNS: readonly RegExp[] = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[^;"']*?\s+from\s+)?["'](@sf6-stats\/(?:cli|worker)(?:\/[^"']*)?|\.\.\/(?:\.\.\/)*(?:cli|worker)(?:\/[^"']*)?)["']/g,
  /\bimport\s*\(\s*["'](@sf6-stats\/(?:cli|worker)(?:\/[^"']*)?|\.\.\/(?:\.\.\/)*(?:cli|worker)(?:\/[^"']*)?)["']\s*\)/g,
  /\brequire\s*\(\s*["'](@sf6-stats\/(?:cli|worker)(?:\/[^"']*)?|\.\.\/(?:\.\.\/)*(?:cli|worker)(?:\/[^"']*)?)["']\s*\)/g,
];

function findBannedLockfiles(paths: readonly string[]): string[] {
  return paths.filter((entry) =>
    BANNED_LOCKFILES.some((lockfile) => entry === lockfile || entry.endsWith(`/${lockfile}`)),
  );
}

function findBannedDependencies(manifest: PackageManifest): string[] {
  const found = new Set<string>();
  for (const section of DEP_SECTIONS) {
    const deps = manifest[section];
    if (!deps) {
      continue;
    }
    for (const banned of BANNED_DEPENDENCIES) {
      if (Object.hasOwn(deps, banned)) {
        found.add(`${section}:${banned}`);
      }
    }
  }
  return [...found].sort();
}

function findForbiddenCrossPackageImports(source: string): string[] {
  const found = new Set<string>();
  for (const pattern of FORBIDDEN_CROSS_PKG_PATTERNS) {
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

function runCommand(
  cmd: readonly string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function initTempSafetyRepo(): { repoDir: string; safetyScript: string; hookScript: string } {
  const repoDir = mkdtempSync(join(tmpdir(), "sf6-safety-test-"));
  const safetyDir = join(repoDir, ".agents/skills/git-pr-workflow/scripts");
  const hooksDir = join(repoDir, ".githooks");
  mkdirSync(safetyDir, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });

  const safetyScript = join(safetyDir, "check-public-safety.sh");
  const safetyTs = join(safetyDir, "check-public-safety.ts");
  const hookScript = join(hooksDir, "pre-commit");
  cpSync(
    join(REPO_ROOT, ".agents/skills/git-pr-workflow/scripts/check-public-safety.sh"),
    safetyScript,
  );
  cpSync(
    join(REPO_ROOT, ".agents/skills/git-pr-workflow/scripts/check-public-safety.ts"),
    safetyTs,
  );
  cpSync(join(REPO_ROOT, ".githooks/pre-commit"), hookScript);

  const init = runCommand(["git", "init", "-b", "main"], repoDir);
  expect(init.exitCode).toBe(0);
  writeFileSync(join(repoDir, "README.md"), "# temp safety repo\n");
  expect(
    runCommand(
      [
        "git",
        "add",
        "README.md",
        ".githooks/pre-commit",
        ".agents/skills/git-pr-workflow/scripts/check-public-safety.sh",
        ".agents/skills/git-pr-workflow/scripts/check-public-safety.ts",
      ],
      repoDir,
    ).exitCode,
  ).toBe(0);
  expect(
    runCommand(
      [
        "git",
        "-c",
        "user.name=edwardkcyu",
        "-c",
        "user.email=edwardkcyu@gmail.com",
        "commit",
        "-m",
        "init",
      ],
      repoDir,
    ).exitCode,
  ).toBe(0);

  return { repoDir, safetyScript, hookScript };
}

describe("pure Bun stack and boundary invariants", () => {
  test("helper functions detect deliberate lockfile, dependency, and cross-package violations", () => {
    expect(
      findBannedLockfiles([
        "bun.lock",
        "package-lock.json",
        "packages/web/pnpm-lock.yaml",
        "yarn.lock",
      ]),
    ).toEqual(["package-lock.json", "packages/web/pnpm-lock.yaml", "yarn.lock"]);

    expect(
      findBannedDependencies({
        dependencies: { "better-sqlite3": "^11.0.0", zod: "^4.0.0" },
        devDependencies: { express: "^5.0.0" },
      }),
    ).toEqual(["dependencies:better-sqlite3", "devDependencies:express"]);

    const sampleImports = [
      'import { runCli } from "@sf6-stats/cli";',
      'import { queryMatches } from "@sf6-stats/worker/src/queries";',
      'const mod = await import("@sf6-stats/worker");',
      'import { foo } from "../../cli/src/index";',
      'import { computeEloDelta } from "@sf6-stats/shared/elo";',
    ].join("\n");
    expect(findForbiddenCrossPackageImports(sampleImports)).toEqual([
      "../../cli/src/index",
      "@sf6-stats/cli",
      "@sf6-stats/worker",
      "@sf6-stats/worker/src/queries",
    ]);
  });

  test("repository uses bun.lock exclusively with no npm/pnpm/yarn lockfiles", async () => {
    expect(existsSync(join(REPO_ROOT, "bun.lock"))).toBe(true);

    const candidatePaths: string[] = [];
    for (const lockfile of BANNED_LOCKFILES) {
      if (existsSync(join(REPO_ROOT, lockfile))) {
        candidatePaths.push(lockfile);
      }
    }

    const pkgGlob = new Bun.Glob("packages/*/package.json");
    for await (const relPkgPath of pkgGlob.scan({ cwd: REPO_ROOT })) {
      const pkgDir = relPkgPath.replace(/\/package\.json$/, "");
      for (const lockfile of BANNED_LOCKFILES) {
        if (existsSync(join(REPO_ROOT, pkgDir, lockfile))) {
          candidatePaths.push(`${pkgDir}/${lockfile}`);
        }
      }
    }

    expect(findBannedLockfiles(candidatePaths)).toEqual([]);
  });

  test("no workspace package.json depends on better-sqlite3 or express", async () => {
    const manifests: string[] = ["package.json"];
    const pkgGlob = new Bun.Glob("packages/*/package.json");
    for await (const relPkgPath of pkgGlob.scan({ cwd: REPO_ROOT })) {
      manifests.push(relPkgPath.replaceAll("\\", "/"));
    }

    expect(manifests.length).toBeGreaterThanOrEqual(5);

    const offenders: Array<{ file: string; deps: string[] }> = [];
    for (const relPath of manifests) {
      const manifest = (await Bun.file(join(REPO_ROOT, relPath)).json()) as PackageManifest;
      const banned = findBannedDependencies(manifest);
      if (banned.length > 0) {
        offenders.push({ file: relPath, deps: banned });
      }
    }

    expect(offenders).toEqual([]);
  });

  test("web and extension sources never import @sf6-stats/cli or @sf6-stats/worker", async () => {
    const srcDirs = ["packages/web/src", "packages/extension/src"] as const;
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const offenders: Array<{ file: string; imports: string[] }> = [];

    for (const srcDir of srcDirs) {
      let scannedCount = 0;
      for await (const relPath of glob.scan({ cwd: join(REPO_ROOT, srcDir) })) {
        scannedCount += 1;
        const content = await Bun.file(join(REPO_ROOT, srcDir, relPath)).text();
        const forbidden = findForbiddenCrossPackageImports(content);
        if (forbidden.length > 0) {
          offenders.push({
            file: `${srcDir}/${relPath.replaceAll("\\", "/")}`,
            imports: forbidden,
          });
        }
      }
      expect(scannedCount).toBeGreaterThan(0);
    }

    expect(offenders).toEqual([]);
  });
});

describe("pre-commit hook and check-public-safety.sh --ci", () => {
  test("versioned pre-commit hook is executable and ensure-git-identity.sh wires core.hooksPath", async () => {
    const hookPath = join(REPO_ROOT, ".githooks/pre-commit");
    expect(existsSync(hookPath)).toBe(true);
    expect((statSync(hookPath).mode & 0o111) !== 0).toBe(true);

    const syntaxCheck = runCommand(["bash", "-n", ".githooks/pre-commit"], REPO_ROOT);
    expect(syntaxCheck.exitCode).toBe(0);

    const identityScript = await Bun.file(
      join(REPO_ROOT, ".agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh"),
    ).text();
    expect(identityScript).toContain("git config --local core.hooksPath .githooks");
  });

  test("check-public-safety.sh --ci passes cleanly without local git identity and rejects unknown flags", () => {
    const { repoDir, safetyScript } = initTempSafetyRepo();
    try {
      const ok = runCommand(["bash", safetyScript, "--ci"], repoDir);
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toContain("CI mode");

      const badFlag = runCommand(["bash", safetyScript, "--bogus"], repoDir);
      expect(badFlag.exitCode).toBe(1);

      const baseWithoutCi = runCommand(["bash", safetyScript, "--base", "main"], repoDir);
      expect(baseWithoutCi.exitCode).toBe(1);

      const invalidBase = runCommand(
        ["bash", safetyScript, "--ci", "--base", "nonexistent-ref-xyz"],
        repoDir,
      );
      expect(invalidBase.exitCode).toBe(1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("check-public-safety.sh --ci fails on tracked forbidden paths and synthetic secrets", () => {
    const { repoDir, safetyScript } = initTempSafetyRepo();
    try {
      writeFileSync(join(repoDir, ".dev.vars"), "DUMMY=1\n");
      expect(runCommand(["git", "add", ".dev.vars"], repoDir).exitCode).toBe(0);
      const pathFail = runCommand(["bash", safetyScript, "--ci"], repoDir);
      expect(pathFail.exitCode).toBe(1);
      expect(pathFail.stdout).toContain(".dev.vars");

      expect(runCommand(["git", "rm", "--cached", ".dev.vars"], repoDir).exitCode).toBe(0);
      rmSync(join(repoDir, ".dev.vars"));

      const syntheticToken = ["ghp_", "0123456789abcdef"].join("");
      writeFileSync(join(repoDir, "leak.txt"), `token=${syntheticToken}\n`);
      expect(runCommand(["git", "add", "leak.txt"], repoDir).exitCode).toBe(0);
      const secretFail = runCommand(["bash", safetyScript, "--ci"], repoDir);
      expect(secretFail.exitCode).toBe(1);
      expect(secretFail.stdout).toContain("potential secret");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("pre-commit hook runs in both repo root and linked git worktree", () => {
    const { repoDir, hookScript } = initTempSafetyRepo();
    const worktreeDir = join(repoDir, ".worktrees/test-branch");
    try {
      expect(
        runCommand(["git", "config", "--local", "user.name", "edwardkcyu"], repoDir).exitCode,
      ).toBe(0);
      expect(
        runCommand(["git", "config", "--local", "user.email", "edwardkcyu@gmail.com"], repoDir)
          .exitCode,
      ).toBe(0);
      expect(
        runCommand(["git", "config", "--local", "core.hooksPath", ".githooks"], repoDir).exitCode,
      ).toBe(0);

      writeFileSync(join(repoDir, "note.txt"), "safe content\n");
      expect(runCommand(["git", "add", "note.txt"], repoDir).exitCode).toBe(0);
      const rootHook = runCommand(["bash", hookScript], repoDir);
      expect(rootHook.exitCode).toBe(0);

      expect(
        runCommand(["git", "worktree", "add", "-b", "test-branch", worktreeDir, "main"], repoDir)
          .exitCode,
      ).toBe(0);
      writeFileSync(join(worktreeDir, "wt-note.txt"), "safe worktree content\n");
      expect(runCommand(["git", "add", "wt-note.txt"], worktreeDir).exitCode).toBe(0);
      const wtHook = runCommand(["bash", join(worktreeDir, ".githooks/pre-commit")], worktreeDir);
      expect(wtHook.exitCode).toBe(0);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
