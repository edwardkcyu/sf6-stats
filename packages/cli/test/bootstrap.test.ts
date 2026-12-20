import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  SF6_STATS_VERSION,
  resolvePhaseForTimestamp,
  type PhaseDefinition,
  type PlayerConfig,
} from "@sf6-stats/shared";

const WORKTREE_ROOT = new URL("../../../", import.meta.url);
const WORKTREE_CWD = Bun.fileURLToPath(WORKTREE_ROOT);

async function readJson<T>(relativePath: string): Promise<T> {
  return (await Bun.file(new URL(relativePath, WORKTREE_ROOT)).json()) as T;
}

async function runSf6Cli(args: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn(["bun", "run", "packages/cli/src/index.ts", ...args], {
    cwd: WORKTREE_CWD,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("PR #1 workspace bootstrap", () => {
  test("config/player.json is pre-configured for CFN 1155748759 Ryu", async () => {
    const player = await readJson<PlayerConfig>("config/player.json");

    expect(player.cfnId).toBe(1155748759);
    expect(player.mainChar).toBe("ryu");
    expect(player.mainCharId).toBe(1);
    expect(player.defaultControlType).toBe("classic");
    expect(player.locale).toBe("en");
    expect(player.bucklerProfileUrl).toBe(
      "https://www.streetfighter.com/6/buckler/en/profile/1155748759",
    );
  });

  test("config/phases.json defines contiguous phases 0..14", async () => {
    const phases = await readJson<PhaseDefinition[]>("config/phases.json");

    expect(phases).toHaveLength(15);
    expect(phases[0]?.phaseId).toBe(0);
    expect(phases[14]?.phaseId).toBe(14);
    expect(phases[14]?.endsAt).toBeNull();

    for (let i = 0; i < phases.length; i++) {
      const current = phases[i];
      expect(current).toBeDefined();
      expect(current?.phaseId).toBe(i);

      if (i > 0) {
        const previous = phases[i - 1];
        expect(previous?.endsAt).toBe(current?.startsAt);
      }
    }
  });

  test("resolvePhaseForTimestamp handles boundaries including Phase 7 shift and active Phase 14", async () => {
    const phases = await readJson<PhaseDefinition[]>("config/phases.json");

    const preLaunch = Math.floor(Date.parse("2023-06-01T23:59:59Z") / 1000);
    const launch = Math.floor(Date.parse("2023-06-02T00:00:00Z") / 1000);
    const beforePhase2 = Math.floor(Date.parse("2023-11-01T06:59:59Z") / 1000);
    const atPhase2 = Math.floor(Date.parse("2023-11-01T07:00:00Z") / 1000);
    const beforePhase7 = Math.floor(Date.parse("2025-02-04T23:59:59Z") / 1000);
    const atPhase7 = Math.floor(Date.parse("2025-02-05T00:00:00Z") / 1000);
    const activePhase14 = Math.floor(Date.parse("2026-11-30T00:00:00Z") / 1000);

    expect(resolvePhaseForTimestamp(phases, preLaunch)).toBeNull();
    expect(resolvePhaseForTimestamp(phases, launch)?.phaseId).toBe(0);
    expect(resolvePhaseForTimestamp(phases, beforePhase2)?.phaseId).toBe(1);
    expect(resolvePhaseForTimestamp(phases, atPhase2)?.phaseId).toBe(2);
    expect(resolvePhaseForTimestamp(phases, beforePhase7)?.phaseId).toBe(6);
    expect(resolvePhaseForTimestamp(phases, atPhase7)?.phaseId).toBe(7);
    expect(resolvePhaseForTimestamp(phases, activePhase14)?.phaseId).toBe(14);
  });

  test("sf6 CLI supports --version, --help, and rejects unknown flags", async () => {
    const versionRes = await runSf6Cli(["--version"]);
    expect(versionRes.exitCode).toBe(0);
    expect(versionRes.stdout).toContain(SF6_STATS_VERSION);
    expect(versionRes.stdout).toContain("1155748759");
    expect(versionRes.stdout).toContain("ryu");

    const helpRes = await runSf6Cli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage:");
    expect(helpRes.stdout).toContain("CFN 1155748759");

    const unknownRes = await runSf6Cli(["--unknown-flag"]);
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain("Unknown command or flag");
  });

  test("workspace skills and .coderabbit.yaml exist with valid frontmatter", async () => {
    const coderabbitCfg = await Bun.file(new URL(".coderabbit.yaml", WORKTREE_ROOT)).text();
    expect(coderabbitCfg).toContain("schema.v2.json");
    expect(coderabbitCfg).toContain("AGENTS.md");

    const skillNames = [
      "git-pr-workflow",
      "sf6-buckler-domain",
      "pr-review",
      "coderabbit-triage",
      "spec-status",
      "spec-authoring",
    ] as const;

    for (const skill of skillNames) {
      const content = await Bun.file(
        new URL(`.agents/skills/${skill}/SKILL.md`, WORKTREE_ROOT),
      ).text();
      expect(content.startsWith("---\n")).toBe(true);
      expect(content).toContain(`name: ${skill}`);
      expect(content).toContain("description:");
    }

    expect(
      existsSync(
        new URL(".agents/skills/spec-authoring/resources/spec-template.md", WORKTREE_ROOT),
      ),
    ).toBe(true);
  });

  test("local multi-agent pr-review is primary and CodeRabbit auto-review is disabled", async () => {
    const coderabbitCfg = await Bun.file(new URL(".coderabbit.yaml", WORKTREE_ROOT)).text();
    expect(coderabbitCfg).toMatch(/auto_review:[\s\S]*?enabled:\s*false/);

    const rubric = await Bun.file(
      new URL(".agents/skills/pr-review/references/review-rubric.md", WORKTREE_ROOT),
    ).text();
    expect(rubric).toContain("<!-- sf6-antigravity-pr-review -->");
    expect(rubric).toContain("Public-Repo Privacy & Log Safety");
    expect(rubric).toContain("Pure Bun & Cloudflare `workerd` Stack");
    expect(rubric).toContain("SF6 Domain Invariants");
    expect(rubric).toContain("D1 Migration & Query Safety");

    expect(
      existsSync(
        new URL(".agents/skills/pr-review/references/multi-review-workflow.md", WORKTREE_ROOT),
      ),
    ).toBe(true);

    const agentsMd = await Bun.file(new URL("AGENTS.md", WORKTREE_ROOT)).text();
    expect(agentsMd).toContain("pr-review/SKILL.md");
    expect(agentsMd).not.toContain('--body "@coderabbitai review"');
  });

  test("skill shell scripts pass bash -n without Python dependencies", async () => {
    const scripts = [
      ".agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh",
      ".agents/skills/git-pr-workflow/scripts/create-worktree.sh",
      ".agents/skills/git-pr-workflow/scripts/check-public-safety.sh",
      ".agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh",
      ".agents/skills/pr-review/scripts/post-pr-review.sh",
      ".agents/skills/coderabbit-triage/scripts/fetch-coderabbit-reviews.sh",
      ".agents/skills/spec-status/scripts/check-spec-status.sh",
    ] as const;

    for (const relPath of scripts) {
      const proc = Bun.spawn(["bash", "-n", relPath], {
        cwd: WORKTREE_CWD,
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    }

    const createWorktreeScript = await Bun.file(
      new URL(".agents/skills/git-pr-workflow/scripts/create-worktree.sh", WORKTREE_ROOT),
    ).text();
    const postScript = await Bun.file(
      new URL(".agents/skills/pr-review/scripts/post-pr-review.sh", WORKTREE_ROOT),
    ).text();
    const fetchScript = await Bun.file(
      new URL(
        ".agents/skills/coderabbit-triage/scripts/fetch-coderabbit-reviews.sh",
        WORKTREE_ROOT,
      ),
    ).text();
    const specStatusScript = await Bun.file(
      new URL(".agents/skills/spec-status/scripts/check-spec-status.sh", WORKTREE_ROOT),
    ).text();

    expect(createWorktreeScript).not.toContain("python3");
    expect(postScript).not.toContain("python3");
    expect(fetchScript).not.toContain("python3");
    expect(specStatusScript).not.toContain("python3");
  });

  test("obsolete local-DB artifacts are removed and create-worktree.sh / check-public-safety.sh enforce Cloudflare-era rules", async () => {
    expect(existsSync(new URL(".worktreeinclude", WORKTREE_ROOT))).toBe(false);
    expect(existsSync(new URL(".agents/skills/bun-sqlite-perf", WORKTREE_ROOT))).toBe(false);

    const gitignore = await Bun.file(new URL(".gitignore", WORKTREE_ROOT)).text();
    expect(gitignore).toMatch(/^data\/$/m);

    const safetyScript = await Bun.file(
      new URL(".agents/skills/git-pr-workflow/scripts/check-public-safety.sh", WORKTREE_ROOT),
    ).text();
    expect(safetyScript).toContain("check-public-safety.ts");
    expect(safetyScript).not.toContain("python3");

    const safetyTs = await Bun.file(
      new URL(".agents/skills/git-pr-workflow/scripts/check-public-safety.ts", WORKTREE_ROOT),
    ).text();
    expect(safetyTs).toContain("--diff-filter=d");
    expect(safetyTs).toContain("^data/");
    expect(safetyTs).toContain("\\\\.dev\\\\.vars");
    expect(safetyTs).toContain("\\\\.wrangler/");

    const scriptPath = ".agents/skills/git-pr-workflow/scripts/create-worktree.sh";
    const createWorktreeScript = await Bun.file(new URL(scriptPath, WORKTREE_ROOT)).text();
    expect(createWorktreeScript).not.toContain(".worktreeinclude");
    expect(createWorktreeScript).not.toContain("--sync-only");

    const helpProc = Bun.spawn(["bash", scriptPath, "--help"], {
      cwd: WORKTREE_CWD,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await helpProc.exited).toBe(0);

    const badBranch = Bun.spawn(["bash", scriptPath, "bad..branch"], {
      cwd: WORKTREE_CWD,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await badBranch.exited).toBe(1);

    const removedSyncOnly = Bun.spawn(["bash", scriptPath, "--sync-only", "/tmp/unused"], {
      cwd: WORKTREE_CWD,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await removedSyncOnly.exited).toBe(1);
  });
});
