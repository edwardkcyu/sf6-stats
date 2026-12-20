import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO_ROOT = dirname(dirname(dirname(dirname(Bun.fileURLToPath(import.meta.url)))));
const WORKTREE_COMMIT_SH = join(
  REPO_ROOT,
  ".agents/skills/git-pr-workflow/scripts/worktree-commit.sh",
);
const WORKTREE_PUSH_SH = join(REPO_ROOT, ".agents/skills/git-pr-workflow/scripts/worktree-push.sh");
const VERIFY_LOCAL_D1_SH = join(
  REPO_ROOT,
  ".agents/skills/verify-sf6-stats/scripts/verify-local-d1.sh",
);

function runScript(scriptPath: string, args: readonly string[]) {
  const proc = Bun.spawnSync([scriptPath, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("fixed-prefix worktree & verification helper scripts", () => {
  test("all helper scripts exist, are executable, and support --help", () => {
    for (const scriptPath of [WORKTREE_COMMIT_SH, WORKTREE_PUSH_SH, VERIFY_LOCAL_D1_SH]) {
      const stats = statSync(scriptPath);
      expect(stats.isFile()).toBe(true);
      expect(stats.mode & 0o111).toBeGreaterThan(0);

      const res = runScript(scriptPath, ["--help"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Usage:");
    }
  });

  test("worktree-commit.sh rejects invalid branches, missing args, and blind staging", () => {
    expect(
      runScript(WORKTREE_COMMIT_SH, ["../escape", "-m", "msg", "--", "README.md"]).exitCode,
    ).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["-bad", "-m", "msg", "--", "README.md"]).exitCode).toBe(
      1,
    );
    expect(runScript(WORKTREE_COMMIT_SH, ["main", "-m", "msg", "--", "README.md"]).exitCode).toBe(
      1,
    );
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "--", "README.md"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg", "--"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg", "--", "."]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg", "--", "./"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg", "--", "-A"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_COMMIT_SH, ["feat-x", "-m", "msg", "--", "--all"]).exitCode).toBe(1);
  });

  test("worktree-push.sh rejects protected and invalid branch names", () => {
    expect(runScript(WORKTREE_PUSH_SH, ["main"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_PUSH_SH, ["master"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_PUSH_SH, ["../escape"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_PUSH_SH, ["-bad"]).exitCode).toBe(1);
    expect(runScript(WORKTREE_PUSH_SH, []).exitCode).toBe(1);
  });

  test("verify-local-d1.sh rejects invalid branch names and unknown flags", () => {
    expect(runScript(VERIFY_LOCAL_D1_SH, ["../escape"]).exitCode).toBe(1);
    expect(runScript(VERIFY_LOCAL_D1_SH, ["-bad"]).exitCode).toBe(1);
    expect(runScript(VERIFY_LOCAL_D1_SH, ["--unknown"]).exitCode).toBe(1);
    expect(runScript(VERIFY_LOCAL_D1_SH, ["a", "b"]).exitCode).toBe(1);
  });
});
