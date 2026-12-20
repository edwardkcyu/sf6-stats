import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CFN_ID, type PhaseDefinition } from "@sf6-stats/shared";
import { runCli } from "../src";
import {
  EXPECTED_GIT_EMAIL,
  EXPECTED_GIT_NAME,
  parseGitHubRepoSlug,
  runSyncCommand,
  runSyncPipeline,
} from "../src/commands/sync";

const TEST_PHASES: PhaseDefinition[] = [
  {
    phaseId: 14,
    season: 4,
    name: "Phase 14",
    patchVersion: "4.02",
    startsAt: 1793491200,
    endsAt: null,
    startsAtIso: "2026-11-01T00:00:00Z",
    endsAtIso: null,
  },
];

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function gitExec(args: readonly string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`);
  }
  return stdout.trim();
}

function makeRawBucklerBatch(replayId: string, uploadedAt = 1795730400) {
  return [
    {
      replay_id: replayId,
      replay_battle_type: 1,
      uploaded_at: uploadedAt,
      player1_info: {
        player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyuMain" },
        character_id: 1,
        character_tool_name: "ryu",
        battle_input_type: 0,
        master_rating: 1684,
        master_rating_ranking: 0,
        league_point: 38210,
        league_rank: 37,
        round_results: [1, 0, 7],
      },
      player2_info: {
        player: { short_id: 2948103741, fighter_id: "KenMainJP" },
        character_id: 10,
        character_tool_name: "ken",
        battle_input_type: 0,
        master_rating: 1702,
        master_rating_ranking: 0,
        league_point: 41200,
        league_rank: 38,
        round_results: [0, 5, 0],
      },
    },
  ];
}

async function createTempSyncRepo() {
  const root = await makeTempDir();
  const remoteDir = join(root, "remote.git");
  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });

  await gitExec(["init", "--bare", remoteDir], root);
  await gitExec(["init", "-b", "main", repoDir], root);
  await gitExec(["config", "--local", "user.name", EXPECTED_GIT_NAME], repoDir);
  await gitExec(["config", "--local", "user.email", EXPECTED_GIT_EMAIL], repoDir);
  await gitExec(["remote", "add", "origin", remoteDir], repoDir);

  const phasesPath = join(repoDir, "config/phases.json");
  await mkdir(join(repoDir, "config"), { recursive: true });
  await Bun.write(phasesPath, JSON.stringify(TEST_PHASES, null, 2));
  await Bun.write(join(repoDir, "README.md"), "# temp sync repo\n");
  await gitExec(["add", "README.md", "config/phases.json"], repoDir);
  await gitExec(["commit", "-m", "chore: init"], repoDir);
  await gitExec(["push", "-u", "origin", "main"], repoDir);

  return {
    root,
    remoteDir,
    repoDir,
    inboxDir: join(repoDir, "data/inbox"),
    dbPath: join(repoDir, "data/sf6_stats.db"),
    archiveDir: join(repoDir, "data/archive"),
    exportDir: join(repoDir, "data/export"),
    notesPath: join(repoDir, "data/private/notes.json"),
    phasesConfigPath: phasesPath,
  };
}

describe("sf6 sync --push automation", () => {
  test("local sync (push: false) ingests inbox and exports Parquet + summary.json", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_LOCAL_1")),
    );

    const res = await runSyncPipeline({
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      push: false,
    });

    expect(res.ingest.insertedCount).toBe(1);
    expect(res.export.matchCount).toBe(1);
    expect(res.git.attempted).toBe(false);
    expect(res.git.skippedReason).toBe("push-not-requested");
    expect(await Bun.file(join(env.exportDir, "matches.parquet")).exists()).toBe(true);
    expect(await Bun.file(join(env.exportDir, "summary.json")).exists()).toBe(true);
  });

  test("push: true commits and pushes ONLY allowlisted archive/export files, never private notes/db/inbox", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await mkdir(join(env.repoDir, "data/private"), { recursive: true });

    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_PUSH_1")),
    );
    await Bun.write(
      env.notesPath,
      JSON.stringify({ players: { "2948103741": { notes: "PRIVATE_TILT_NOTE" } } }),
    );

    const res = await runSyncPipeline({
      push: true,
      direct: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });

    expect(res.git.attempted).toBe(true);
    expect(res.git.committed).toBe(true);
    expect(res.git.pushed).toBe(true);
    expect(res.git.branch).toBe("main");
    expect(res.git.remote).toBe("origin");
    expect(res.git.stagedFiles).toEqual([
      "data/archive/phase_14.jsonl",
      "data/export/matches.parquet",
      "data/export/summary.json",
    ]);

    const committedFiles = await gitExec(["ls-tree", "-r", "--name-only", "main"], env.remoteDir);
    expect(committedFiles).toContain("data/archive/phase_14.jsonl");
    expect(committedFiles).toContain("data/export/matches.parquet");
    expect(committedFiles).toContain("data/export/summary.json");
    expect(committedFiles).not.toContain("data/private/notes.json");
    expect(committedFiles).not.toContain("data/sf6_stats.db");
    expect(committedFiles).not.toContain("data/inbox/batch1.json");

    // Second run is idempotent with no new changes to commit.
    const second = await runSyncPipeline({
      push: true,
      direct: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });
    expect(second.git.committed).toBe(false);
    expect(second.git.pushed).toBe(false);
    expect(second.git.skippedReason).toBe("no-changes");
  });

  test("rejects wrong git identity, unrelated staged files, and invalid inbox JSON; supports dryRun", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_GUARD_1")),
    );

    // Dry-run reports changes without committing.
    const dryRes = await runSyncPipeline({
      push: true,
      dryRun: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });
    expect(dryRes.git.dryRun).toBe(true);
    expect(dryRes.git.committed).toBe(false);
    expect(dryRes.git.changedFiles.length).toBeGreaterThan(0);

    // Unrelated staged file aborts sync --push.
    await Bun.write(join(env.repoDir, "wip.txt"), "unrelated\n");
    await gitExec(["add", "wip.txt"], env.repoDir);
    await expect(
      runSyncPipeline({
        push: true,
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      }),
    ).rejects.toThrow("unrelated staged files");
    await gitExec(["reset", "HEAD", "--", "wip.txt"], env.repoDir);

    // Wrong local git email aborts sync --push.
    await gitExec(["config", "--local", "user.email", "wrong@example.com"], env.repoDir);
    await expect(
      runSyncPipeline({
        push: true,
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      }),
    ).rejects.toThrow("Local git identity must be");

    // Broken inbox JSON aborts before export/commit.
    await Bun.write(join(env.inboxDir, "broken.json"), "{ not valid json");
    await expect(
      runSyncPipeline({
        push: false,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      }),
    ).rejects.toThrow("Sync aborted");
  });

  test("runSyncCommand and runCli support sync --help and local --json execution", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_CLI_1")),
    );

    expect(await runCli(["sync", "--help"])).toBe(0);
    const code = await runSyncCommand([
      "--inbox",
      env.inboxDir,
      "--db",
      env.dbPath,
      "--archive",
      env.archiveDir,
      "--out",
      env.exportDir,
      "--phases",
      env.phasesConfigPath,
      "--notes",
      env.notesPath,
    ]);
    expect(code).toBe(0);
  });

  test("strips inherited GIT_*_EMAIL overrides, rejects branch mismatch, retries unpushed commits, and blocks unapproved outgoing commits", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_SEC_1")),
    );

    // 1. Inherited GIT_AUTHOR_EMAIL / GIT_COMMITTER_EMAIL must not override expected identity.
    const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
    const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
    process.env.GIT_AUTHOR_EMAIL = "leak@work.example";
    process.env.GIT_COMMITTER_EMAIL = "leak@work.example";
    try {
      const res = await runSyncPipeline({
        push: true,
        direct: true,
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      });
      expect(res.git.pushed).toBe(true);
      const committedEmails = await gitExec(["log", "-1", "--format=%ae|%ce"], env.repoDir);
      expect(committedEmails).toBe(`${EXPECTED_GIT_EMAIL}|${EXPECTED_GIT_EMAIL}`);
    } finally {
      if (prevAuthorEmail === undefined) {
        delete process.env.GIT_AUTHOR_EMAIL;
      } else {
        process.env.GIT_AUTHOR_EMAIL = prevAuthorEmail;
      }
      if (prevCommitterEmail === undefined) {
        delete process.env.GIT_COMMITTER_EMAIL;
      } else {
        process.env.GIT_COMMITTER_EMAIL = prevCommitterEmail;
      }
    }

    // 2. Mismatched --branch is rejected.
    await expect(
      runSyncPipeline({
        push: true,
        direct: true,
        branch: "other-branch",
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      }),
    ).rejects.toThrow("does not match checked-out branch");

    // 3. Unapproved local commit ahead of origin/main blocks push.
    await Bun.write(join(env.repoDir, "secret-notes.txt"), "private\n");
    await gitExec(["add", "secret-notes.txt"], env.repoDir);
    await gitExec(["commit", "-m", "chore: accidental local commit"], env.repoDir);

    await expect(
      runSyncPipeline({
        push: true,
        direct: true,
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
      }),
    ).rejects.toThrow("outgoing commit range includes unapproved file");

    // Reset back to origin/main and test retry of an approved unpushed commit.
    await gitExec(["reset", "--hard", "origin/main"], env.repoDir);
    await Bun.write(
      join(env.inboxDir, "batch2.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_SEC_2", 1795731000)),
    );
    await runSyncPipeline({
      push: false,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });
    await gitExec(
      [
        "add",
        "data/archive/phase_14.jsonl",
        "data/export/matches.parquet",
        "data/export/summary.json",
      ],
      env.repoDir,
    );
    await gitExec(["commit", "-m", "data(sync): offline commit"], env.repoDir);

    const retryRes = await runSyncPipeline({
      push: true,
      direct: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });
    expect(retryRes.git.committed).toBe(false);
    expect(retryRes.git.pushed).toBe(true);
    expect(retryRes.git.commitSha).toBeTruthy();
  });

  test("runSyncPipeline({ push: true }) stages and commits data/archive/rating_snapshots.jsonl when present", async () => {
    const env = await createTempSyncRepo();
    await Bun.write(
      join(env.inboxDir, "batch.json"),
      JSON.stringify(makeRawBucklerBatch("SYNC_SNAP_1", 1796545862)),
    );
    await Bun.write(
      join(env.archiveDir, "rating_snapshots.jsonl"),
      `${JSON.stringify({
        v: 1,
        captured_at: 1796545900,
        phase_id: 14,
        my_cfn_id: DEFAULT_CFN_ID,
        my_char_id: "ryu",
        master_rating: 1253,
        master_rating_ranking: 531524,
        league_point: 35172,
        league_rank: 36,
        raw_source: "buckler-play",
      })}\n`,
    );

    const res = await runSyncPipeline({
      push: true,
      direct: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });

    expect(res.git.committed).toBe(true);
    expect(res.git.pushed).toBe(true);
    expect(res.git.stagedFiles).toContain("data/archive/rating_snapshots.jsonl");
  });

  test("runSyncPipeline({ push: false }) hydrates cold DB from snapshot-only archive with zero phase files", async () => {
    const env = await createTempSyncRepo();
    await rm(env.dbPath, { force: true });
    await Bun.write(
      join(env.archiveDir, "rating_snapshots.jsonl"),
      `${JSON.stringify({
        v: 1,
        captured_at: 1796545900,
        phase_id: 14,
        my_cfn_id: DEFAULT_CFN_ID,
        my_char_id: "ryu",
        master_rating: 1253,
        master_rating_ranking: 531524,
        league_point: 35172,
        league_rank: 36,
        raw_source: "buckler-play",
      })}\n`,
    );

    const res = await runSyncPipeline({
      push: false,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });

    expect(res.rebuiltFromArchive).toBe(true);
    expect(res.export.matchCount).toBe(0);
  });

  test("PR-first push creates data-sync branch from main, pushes, opens PR, and reuses PR on subsequent syncs", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("PR_SYNC_1")),
    );
    await Bun.write(
      join(env.archiveDir, "rating_snapshots.jsonl"),
      `${JSON.stringify({
        v: 1,
        captured_at: 1796545900,
        phase_id: 14,
        my_cfn_id: DEFAULT_CFN_ID,
        my_char_id: "ryu",
        master_rating: 1253,
        master_rating_ranking: 531524,
        league_point: 35172,
        league_rank: 36,
        raw_source: "buckler-play",
      })}\n`,
    );

    const prCalls: string[][] = [];
    const mockPrRunner = async (args: readonly string[]) => {
      prCalls.push([...args]);
      if (args[1] === "list") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      if (args[1] === "create") {
        return {
          exitCode: 0,
          stdout: "https://github.com/edwardkcyu/sf6-stats/pull/99\n",
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected gh call" };
    };

    const fixedNow = new Date("2026-12-07T16:48:00.000Z");
    const res1 = await runSyncPipeline({
      push: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      prRunner: mockPrRunner,
      now: fixedNow,
    });

    expect(res1.git.prMode).toBe(true);
    expect(res1.git.baseBranch).toBe("main");
    expect(res1.git.branch).toBe("data-sync-20261207-164800");
    expect(res1.git.committed).toBe(true);
    expect(res1.git.pushed).toBe(true);
    expect(res1.git.prCreated).toBe(true);
    expect(res1.git.prUrl).toBe("https://github.com/edwardkcyu/sf6-stats/pull/99");
    expect(prCalls.map((c) => `${c[0]} ${c[1]}`)).toEqual(["pr list", "pr create"]);

    // main remains at origin/main; head branch has the new commit on remote.
    const mainHead = await gitExec(["rev-parse", "main"], env.repoDir);
    const originMainHead = await gitExec(["rev-parse", "origin/main"], env.repoDir);
    expect(mainHead).toBe(originMainHead);
    const remoteBranchFiles = await gitExec(
      ["ls-tree", "-r", "--name-only", "data-sync-20261207-164800"],
      env.remoteDir,
    );
    expect(remoteBranchFiles).toContain("data/archive/phase_14.jsonl");
    expect(remoteBranchFiles).toContain("data/archive/rating_snapshots.jsonl");
    expect(remoteBranchFiles).toContain("data/export/matches.parquet");
    expect(remoteBranchFiles).toContain("data/export/summary.json");

    // Re-running on the same data-sync branch with a new match reuses the open PR.
    await Bun.write(
      join(env.inboxDir, "batch2.json"),
      JSON.stringify(makeRawBucklerBatch("PR_SYNC_2", 1795731000)),
    );
    const prCalls2: string[][] = [];
    const res2 = await runSyncPipeline({
      push: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      prRunner: async (args) => {
        prCalls2.push([...args]);
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ url: "https://github.com/edwardkcyu/sf6-stats/pull/99" }]),
          stderr: "",
        };
      },
    });
    expect(res2.git.branch).toBe("data-sync-20261207-164800");
    expect(res2.git.committed).toBe(true);
    expect(res2.git.pushed).toBe(true);
    expect(res2.git.prCreated).toBe(false);
    expect(res2.git.prUrl).toBe("https://github.com/edwardkcyu/sf6-stats/pull/99");
    expect(prCalls2).toHaveLength(1);
    expect(prCalls2[0]![1]).toBe("list");
  });

  test("PR-first push rescues safe unpushed commit on main, blocks unsafe commits, and skips no-changes/dry-run", async () => {
    const env = await createTempSyncRepo();
    await mkdir(env.inboxDir, { recursive: true });
    await Bun.write(
      join(env.inboxDir, "seed.json"),
      JSON.stringify(makeRawBucklerBatch("PR_SEED_0")),
    );
    await runSyncPipeline({
      push: true,
      direct: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
    });
    await rm(join(env.inboxDir, "seed.json"), { force: true });

    let prInvoked = false;
    const neverPrRunner = async () => {
      prInvoked = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    // 1. No changes on main -> skips without branching or calling gh.
    const noChangeRes = await runSyncPipeline({
      push: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      prRunner: neverPrRunner,
    });
    expect(noChangeRes.git.skippedReason).toBe("no-changes");
    expect(prInvoked).toBe(false);
    expect(await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir)).toBe("main");

    // 2. Rejects --branch main when in PR mode.
    await Bun.write(
      join(env.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("PR_GUARD_1")),
    );
    await expect(
      runSyncPipeline({
        push: true,
        branch: "main",
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
        prRunner: neverPrRunner,
      }),
    ).rejects.toThrow("Cannot use protected base branch 'main'");

    // 3. Dry-run on main does not create a branch or invoke gh.
    const dryRes = await runSyncPipeline({
      push: true,
      dryRun: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      prRunner: neverPrRunner,
      now: new Date("2026-12-07T16:50:00.000Z"),
    });
    expect(dryRes.git.prMode).toBe(true);
    expect(dryRes.git.skippedReason).toBe("dry-run");
    expect(dryRes.git.branch).toBe("data-sync-20261207-165000");
    expect(prInvoked).toBe(false);
    expect(await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir)).toBe("main");

    // 4. Safe unpushed commit already on main (like d9aa017) is moved to data-sync branch and main is reset.
    await gitExec(
      [
        "add",
        "data/archive/phase_14.jsonl",
        "data/export/matches.parquet",
        "data/export/summary.json",
      ],
      env.repoDir,
    );
    await gitExec(["commit", "-m", "data(sync): stranded on main"], env.repoDir);
    const rescueRes = await runSyncPipeline({
      push: true,
      repoDir: env.repoDir,
      inboxDir: env.inboxDir,
      dbPath: env.dbPath,
      archiveDir: env.archiveDir,
      exportDir: env.exportDir,
      phasesConfigPath: env.phasesConfigPath,
      notesPath: env.notesPath,
      now: new Date("2026-12-07T16:55:00.000Z"),
      prRunner: async (args) => {
        if (args[1] === "list") {
          return { exitCode: 0, stdout: "[]", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: "https://github.com/edwardkcyu/sf6-stats/pull/100\n",
          stderr: "",
        };
      },
    });
    expect(rescueRes.git.pushed).toBe(true);
    expect(rescueRes.git.committed).toBe(false);
    expect(rescueRes.git.branch).toBe("data-sync-20261207-165500");
    expect(rescueRes.git.prUrl).toBe("https://github.com/edwardkcyu/sf6-stats/pull/100");
    expect(await gitExec(["rev-parse", "main"], env.repoDir)).toBe(
      await gitExec(["rev-parse", "origin/main"], env.repoDir),
    );

    // 5. Unsafe unpushed commit on main aborts before creating a branch.
    await gitExec(["checkout", "main"], env.repoDir);
    await Bun.write(join(env.repoDir, "secret-notes.txt"), "private\n");
    await gitExec(["add", "secret-notes.txt"], env.repoDir);
    await gitExec(["commit", "-m", "chore: unsafe commit on main"], env.repoDir);

    await expect(
      runSyncPipeline({
        push: true,
        repoDir: env.repoDir,
        inboxDir: env.inboxDir,
        dbPath: env.dbPath,
        archiveDir: env.archiveDir,
        exportDir: env.exportDir,
        phasesConfigPath: env.phasesConfigPath,
        notesPath: env.notesPath,
        prRunner: neverPrRunner,
      }),
    ).rejects.toThrow("outgoing commit range includes unapproved file");
    expect(await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir)).toBe("main");
  });

  test("PR-mode hardening: catches add+delete intermediate commits, fails closed on missing base ref, protects main with --base release, and binds GitHub --repo", async () => {
    expect(parseGitHubRepoSlug("git@github.com:edwardkcyu/sf6-stats.git")).toBe(
      "edwardkcyu/sf6-stats",
    );
    expect(parseGitHubRepoSlug("https://github.com/edwardkcyu/sf6-stats.git")).toBe(
      "edwardkcyu/sf6-stats",
    );
    expect(parseGitHubRepoSlug("https://github.com/edwardkcyu/sf6-stats")).toBe(
      "edwardkcyu/sf6-stats",
    );
    expect(parseGitHubRepoSlug("/tmp/bare/remote.git")).toBeNull();

    // 1. Add+delete private file across two commits on main is caught by per-commit log scan.
    const env1 = await createTempSyncRepo();
    await mkdir(env1.inboxDir, { recursive: true });
    await Bun.write(join(env1.repoDir, "secret-notes.txt"), "private\n");
    await gitExec(["add", "secret-notes.txt"], env1.repoDir);
    await gitExec(["commit", "-m", "chore: add private file"], env1.repoDir);
    await rm(join(env1.repoDir, "secret-notes.txt"), { force: true });
    await gitExec(["add", "-A", "secret-notes.txt"], env1.repoDir);
    await gitExec(["commit", "-m", "chore: remove private file"], env1.repoDir);
    await Bun.write(
      join(env1.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("HIST_1")),
    );

    await expect(
      runSyncPipeline({
        push: true,
        repoDir: env1.repoDir,
        inboxDir: env1.inboxDir,
        dbPath: env1.dbPath,
        archiveDir: env1.archiveDir,
        exportDir: env1.exportDir,
        phasesConfigPath: env1.phasesConfigPath,
        notesPath: env1.notesPath,
        prRunner: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
      }),
    ).rejects.toThrow("outgoing commit range includes unapproved file 'secret-notes.txt'");

    // 2. Missing remote tracking ref in PR mode fails closed without branching or pushing.
    const env2 = await createTempSyncRepo();
    await mkdir(env2.inboxDir, { recursive: true });
    await Bun.write(
      join(env2.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("NOREF_1")),
    );
    await gitExec(["update-ref", "-d", "refs/remotes/origin/main"], env2.repoDir);
    await expect(
      runSyncPipeline({
        push: true,
        repoDir: env2.repoDir,
        inboxDir: env2.inboxDir,
        dbPath: env2.dbPath,
        archiveDir: env2.archiveDir,
        exportDir: env2.exportDir,
        phasesConfigPath: env2.phasesConfigPath,
        notesPath: env2.notesPath,
        prRunner: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
      }),
    ).rejects.toThrow("not available as 'origin/main'");
    expect(await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], env2.repoDir)).toBe("main");

    // 3. Running from main with --base release still creates a separate data-sync head and leaves main untouched.
    const env3 = await createTempSyncRepo();
    await mkdir(env3.inboxDir, { recursive: true });
    await gitExec(["branch", "release"], env3.repoDir);
    await gitExec(["push", "-u", "origin", "release"], env3.repoDir);
    await Bun.write(
      join(env3.inboxDir, "batch1.json"),
      JSON.stringify(makeRawBucklerBatch("REL_1")),
    );

    const prArgs: string[][] = [];
    const relRes = await runSyncPipeline({
      push: true,
      baseBranch: "release",
      repoDir: env3.repoDir,
      inboxDir: env3.inboxDir,
      dbPath: env3.dbPath,
      archiveDir: env3.archiveDir,
      exportDir: env3.exportDir,
      phasesConfigPath: env3.phasesConfigPath,
      notesPath: env3.notesPath,
      now: new Date("2026-12-07T17:00:00.000Z"),
      prRunner: async (args) => {
        prArgs.push([...args]);
        if (args[1] === "list") {
          return { exitCode: 0, stdout: "[]", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: "https://github.com/edwardkcyu/sf6-stats/pull/101\n",
          stderr: "",
        };
      },
    });
    expect(relRes.git.branch).toBe("data-sync-20261207-170000");
    expect(relRes.git.baseBranch).toBe("release");
    expect(await gitExec(["rev-parse", "main"], env3.repoDir)).toBe(
      await gitExec(["rev-parse", "origin/main"], env3.repoDir),
    );
    expect(prArgs[1]).toContain("--base");
    expect(prArgs[1]).toContain("release");
  });
});
