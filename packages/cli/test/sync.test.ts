import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CFN_ID, type PhaseDefinition } from "@sf6-stats/shared";
import { runCli } from "../src";
import {
  EXPECTED_GIT_EMAIL,
  EXPECTED_GIT_NAME,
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
    await Bun.write(join(env.inboxDir, "batch1.json"), JSON.stringify(makeRawBucklerBatch("SYNC_LOCAL_1")));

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

    await Bun.write(join(env.inboxDir, "batch1.json"), JSON.stringify(makeRawBucklerBatch("SYNC_PUSH_1")));
    await Bun.write(
      env.notesPath,
      JSON.stringify({ players: { "2948103741": { notes: "PRIVATE_TILT_NOTE" } } }),
    );

    const res = await runSyncPipeline({
      push: true,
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
    await Bun.write(join(env.inboxDir, "batch1.json"), JSON.stringify(makeRawBucklerBatch("SYNC_GUARD_1")));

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
    await Bun.write(join(env.inboxDir, "batch1.json"), JSON.stringify(makeRawBucklerBatch("SYNC_CLI_1")));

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
    await Bun.write(join(env.inboxDir, "batch1.json"), JSON.stringify(makeRawBucklerBatch("SYNC_SEC_1")));

    // 1. Inherited GIT_AUTHOR_EMAIL / GIT_COMMITTER_EMAIL must not override expected identity.
    const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
    const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
    process.env.GIT_AUTHOR_EMAIL = "leak@work.example";
    process.env.GIT_COMMITTER_EMAIL = "leak@work.example";
    try {
      const res = await runSyncPipeline({
        push: true,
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
    await Bun.write(join(env.inboxDir, "batch2.json"), JSON.stringify(makeRawBucklerBatch("SYNC_SEC_2", 1795731000)));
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
      ["add", "data/archive/phase_14.jsonl", "data/export/matches.parquet", "data/export/summary.json"],
      env.repoDir,
    );
    await gitExec(["commit", "-m", "data(sync): offline commit"], env.repoDir);

    const retryRes = await runSyncPipeline({
      push: true,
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
});
