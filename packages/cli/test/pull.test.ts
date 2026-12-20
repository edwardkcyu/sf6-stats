import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CFN_ID, type ArchiveMatch, type RatingSnapshot } from "@sf6-stats/shared";
import {
  pullFromWorker,
  runPullCommand,
  validatePullUrl,
  type FetchLike,
} from "../src/commands/pull";
import { readArchiveMatches, readRatingSnapshots } from "../src/db";

const WORKTREE_ROOT = new URL("../../../", import.meta.url);
const WORKTREE_CWD = Bun.fileURLToPath(WORKTREE_ROOT);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeArchiveMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "RPL-PULL-001",
    played_at: 1793491260,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: 1,
    rounds_won: 2,
    rounds_lost: 0,
    round_finishes: ["W:OD", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1500,
    my_lp_reported: null,
    my_rank_code: 36,
    opp_cfn_id: 2222222222,
    opp_name: "RivalPlayer",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1495,
    opp_lp: null,
    opp_rank_code: 36,
    raw_source: "buckler-ext",
    ingested_at: 1793491300,
    ...overrides,
  };
}

function makeRatingSnapshot(overrides: Partial<RatingSnapshot> = {}): RatingSnapshot {
  return {
    v: 1,
    captured_at: 1793491400,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    master_rating: 1508,
    master_rating_ranking: 12000,
    league_point: 25000,
    league_rank: 36,
    season_id: 4,
    raw_source: "buckler-play",
    ...overrides,
  };
}

function makeChunkedNdjsonResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
  });
}

describe("validatePullUrl", () => {
  test("accepts https and loopback http URLs and strips trailing slashes", () => {
    expect(validatePullUrl("https://sf6-stats.example.workers.dev///")).toBe(
      "https://sf6-stats.example.workers.dev",
    );
    expect(validatePullUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(validatePullUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(validatePullUrl("http://[::1]:8787/")).toBe("http://[::1]:8787");
  });

  test("rejects cleartext remote URLs, invalid URLs, credentials, queries, and hashes", () => {
    expect(() => validatePullUrl("")).toThrow("must not be empty");
    expect(() => validatePullUrl("not-a-url")).toThrow("Invalid Worker URL");
    expect(() => validatePullUrl("http://sf6-stats.example.workers.dev")).toThrow("Use https://");
    expect(() => validatePullUrl("https://user:pass@sf6-stats.example.workers.dev")).toThrow(
      "embedded credentials",
    );
    expect(() => validatePullUrl("https://sf6-stats.example.workers.dev?foo=bar")).toThrow(
      "query parameters",
    );
    expect(() => validatePullUrl("https://sf6-stats.example.workers.dev#frag")).toThrow(
      "hash fragments",
    );
  });
});

describe("pullFromWorker", () => {
  test("streams multi-chunk NDJSON across phases + snapshots and is idempotent on re-run", async () => {
    const archiveDir = createTempDir("sf6-pull-archive-");
    const phase13Match = makeArchiveMatch({
      replay_id: "RPL-P13-001",
      phase_id: 13,
      played_at: 1785542500,
    });
    const phase14Match = makeArchiveMatch({
      replay_id: "RPL-P14-001",
      phase_id: 14,
      played_at: 1793491260,
    });
    const snapshot = makeRatingSnapshot();

    const matchesNdjson = `${JSON.stringify(phase13Match)}\n\n${JSON.stringify(phase14Match)}\n`;
    const splitAt = Math.floor(JSON.stringify(phase13Match).length / 2);
    const matchesChunks = [
      matchesNdjson.slice(0, splitAt),
      matchesNdjson.slice(splitAt, splitAt + 40),
      matchesNdjson.slice(splitAt + 40),
    ];
    const snapshotsNdjson = `${JSON.stringify(snapshot)}\n`;

    const seenAuthHeaders: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("Authorization") ?? "");
      expect(init?.redirect).toBe("manual");

      if (url.endsWith("/api/export.jsonl?type=matches")) {
        return makeChunkedNdjsonResponse(matchesChunks);
      }
      if (url.endsWith("/api/export.jsonl?type=snapshots")) {
        return makeChunkedNdjsonResponse([snapshotsNdjson.slice(0, 25), snapshotsNdjson.slice(25)]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const first = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev/",
      token: "test-secret-token",
      archiveDir,
      fetchImpl,
    });

    expect(seenAuthHeaders).toEqual(["Bearer test-secret-token", "Bearer test-secret-token"]);
    expect(first.matchesPulled).toBe(2);
    expect(first.matchesAppended).toBe(2);
    expect(first.matchesSkipped).toBe(0);
    expect(first.snapshotsPulled).toBe(1);
    expect(first.snapshotsAppended).toBe(1);
    expect(first.snapshotsSkipped).toBe(0);
    expect(existsSync(join(archiveDir, "phase_13.jsonl"))).toBe(true);
    expect(existsSync(join(archiveDir, "phase_14.jsonl"))).toBe(true);
    expect(existsSync(join(archiveDir, "rating_snapshots.jsonl"))).toBe(true);

    const persistedMatches = await readArchiveMatches(archiveDir);
    expect(persistedMatches.map((m) => m.replay_id)).toEqual(["RPL-P13-001", "RPL-P14-001"]);
    const persistedSnapshots = await readRatingSnapshots(archiveDir);
    expect(persistedSnapshots).toHaveLength(1);
    expect(persistedSnapshots[0]?.master_rating).toBe(1508);

    const second = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev",
      token: "test-secret-token",
      archiveDir,
      fetchImpl,
    });
    expect(second.matchesPulled).toBe(2);
    expect(second.matchesAppended).toBe(0);
    expect(second.matchesSkipped).toBe(2);
    expect(second.snapshotsPulled).toBe(1);
    expect(second.snapshotsAppended).toBe(0);
    expect(second.snapshotsSkipped).toBe(1);
  });

  test("dryRun reports exact counts without writing files and includeSnapshots=false skips snapshots", async () => {
    const archiveDir = createTempDir("sf6-pull-dry-");
    const match = makeArchiveMatch({ replay_id: "RPL-DRY-001" });
    const snapshot = makeRatingSnapshot();
    const requestedUrls: string[] = [];

    const fetchImpl: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.endsWith("type=matches")) {
        return makeChunkedNdjsonResponse([`${JSON.stringify(match)}\n`]);
      }
      if (url.endsWith("type=snapshots")) {
        return makeChunkedNdjsonResponse([`${JSON.stringify(snapshot)}\n`]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const dry = await pullFromWorker({
      url: "http://127.0.0.1:8787",
      token: "dev-token",
      archiveDir,
      dryRun: true,
      fetchImpl,
    });

    expect(dry.dryRun).toBe(true);
    expect(dry.matchesAppended).toBe(1);
    expect(dry.snapshotsAppended).toBe(1);
    expect(dry.filesWritten).toEqual([]);
    expect(readdirSync(archiveDir)).toEqual([]);

    requestedUrls.length = 0;
    const noSnap = await pullFromWorker({
      url: "http://127.0.0.1:8787",
      token: "dev-token",
      archiveDir,
      includeSnapshots: false,
      fetchImpl,
    });
    expect(requestedUrls).toEqual(["http://127.0.0.1:8787/api/export.jsonl?type=matches"]);
    expect(noSnap.matchesAppended).toBe(1);
    expect(noSnap.snapshotsPulled).toBe(0);
    expect(existsSync(join(archiveDir, "rating_snapshots.jsonl"))).toBe(false);
  });

  test("rebuild=true rebuilds local SQLite DB from pulled archive", async () => {
    const rootDir = createTempDir("sf6-pull-rebuild-");
    const archiveDir = join(rootDir, "archive");
    const dbPath = join(rootDir, "sf6_stats.db");
    const match = makeArchiveMatch({ replay_id: "RPL-REBUILD-001" });
    const snapshot = makeRatingSnapshot();

    const fetchImpl: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("type=matches")) {
        return makeChunkedNdjsonResponse([`${JSON.stringify(match)}\n`]);
      }
      return makeChunkedNdjsonResponse([`${JSON.stringify(snapshot)}\n`]);
    };

    const result = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev",
      token: "tok",
      archiveDir,
      dbPath,
      rebuild: true,
      fetchImpl,
    });

    expect(result.rebuildResult).not.toBeNull();
    expect(result.rebuildResult?.matchesInserted).toBe(1);
    expect(result.rebuildResult?.snapshotsInserted).toBe(1);
    expect(existsSync(dbPath)).toBe(true);
  });

  test("rejects 3xx redirects, 401 auth errors, and invalid NDJSON lines before writing", async () => {
    const archiveDir = createTempDir("sf6-pull-err-");

    await expect(
      pullFromWorker({
        url: "https://sf6-stats.example.workers.dev",
        token: "tok",
        archiveDir,
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.test" } }),
      }),
    ).rejects.toThrow("Refusing HTTP redirect (302)");

    await expect(
      pullFromWorker({
        url: "https://sf6-stats.example.workers.dev",
        token: "bad",
        archiveDir,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: "Invalid Bearer token" }), { status: 401 }),
      }),
    ).rejects.toThrow("Authentication failed (HTTP 401)");

    await expect(
      pullFromWorker({
        url: "https://sf6-stats.example.workers.dev",
        token: "tok",
        archiveDir,
        fetchImpl: async () => makeChunkedNdjsonResponse(['{"not":"valid-match"}\n']),
      }),
    ).rejects.toThrow("Invalid matches record at line 1");

    expect(readdirSync(archiveDir)).toEqual([]);
  });

  test("preserves older historical snapshots with matching rating values when newer snapshot exists locally", async () => {
    const archiveDir = createTempDir("sf6-pull-history-snap-");
    const newerSnap = makeRatingSnapshot({ captured_at: 1793491300, master_rating: 1500 });
    const olderSnap = makeRatingSnapshot({ captured_at: 1793491100, master_rating: 1500 });
    const midSnap = makeRatingSnapshot({ captured_at: 1793491200, master_rating: 1510 });

    const fetchOnlyNewer: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("type=matches")) {
        return makeChunkedNdjsonResponse([]);
      }
      return makeChunkedNdjsonResponse([`${JSON.stringify(newerSnap)}\n`]);
    };

    const seed = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev",
      token: "tok",
      archiveDir,
      fetchImpl: fetchOnlyNewer,
    });
    expect(seed.snapshotsAppended).toBe(1);

    const fetchAllThree: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("type=matches")) {
        return makeChunkedNdjsonResponse([]);
      }
      return makeChunkedNdjsonResponse([
        `${JSON.stringify(olderSnap)}\n${JSON.stringify(midSnap)}\n${JSON.stringify(newerSnap)}\n`,
      ]);
    };

    const dry = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev",
      token: "tok",
      archiveDir,
      dryRun: true,
      fetchImpl: fetchAllThree,
    });
    expect(dry.snapshotsAppended).toBe(2);
    expect(dry.snapshotsSkipped).toBe(1);

    const applied = await pullFromWorker({
      url: "https://sf6-stats.example.workers.dev",
      token: "tok",
      archiveDir,
      fetchImpl: fetchAllThree,
    });
    expect(applied.snapshotsAppended).toBe(2);
    expect(applied.snapshotsSkipped).toBe(1);

    const persisted = await readRatingSnapshots(archiveDir);
    expect(persisted.map((s) => s.captured_at)).toEqual([1793491300, 1793491100, 1793491200]);
  });
});

describe("sf6 pull CLI & deploy workflow", () => {
  test("sf6 --help lists pull and sf6 pull --help exits 0", () => {
    const helpProc = Bun.spawnSync(["bun", "run", "packages/cli/src/index.ts", "--help"], {
      cwd: WORKTREE_CWD,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(helpProc.exitCode).toBe(0);
    expect(helpProc.stdout.toString()).toContain("bun run sf6 pull");

    const pullHelpProc = Bun.spawnSync(
      ["bun", "run", "packages/cli/src/index.ts", "pull", "--help"],
      {
        cwd: WORKTREE_CWD,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(pullHelpProc.exitCode).toBe(0);
    expect(pullHelpProc.stdout.toString()).toContain("SF6_INGEST_TOKEN");
  });

  test("runPullCommand validates required env/flags and rejects unknown flags", async () => {
    const prevUrl = process.env.SF6_WORKER_URL;
    const prevToken = process.env.SF6_INGEST_TOKEN;
    try {
      delete process.env.SF6_WORKER_URL;
      delete process.env.SF6_INGEST_TOKEN;

      expect(await runPullCommand([])).toBe(1);
      expect(await runPullCommand(["--url", "https://sf6-stats.example.workers.dev"])).toBe(1);
      expect(await runPullCommand(["--url", "--dry-run"])).toBe(1);
      expect(await runPullCommand(["--unknown-flag"])).toBe(1);
    } finally {
      if (prevUrl !== undefined) {
        process.env.SF6_WORKER_URL = prevUrl;
      } else {
        delete process.env.SF6_WORKER_URL;
      }
      if (prevToken !== undefined) {
        process.env.SF6_INGEST_TOKEN = prevToken;
      } else {
        delete process.env.SF6_INGEST_TOKEN;
      }
    }
  });

  test(".github/workflows/deploy-worker.yml uses code-only triggers and Cloudflare preflight guards", async () => {
    const workflow = await Bun.file(
      new URL(".github/workflows/deploy-worker.yml", WORKTREE_ROOT),
    ).text();

    expect(workflow).toContain("packages/worker/**");
    expect(workflow).toContain("packages/web/**");
    expect(workflow).toContain("packages/shared/**");
    expect(workflow).not.toContain("data/archive");
    expect(workflow).not.toContain("data/export");
    expect(workflow).toContain("bunx wrangler@4 d1 migrations apply sf6-stats --remote");
    expect(workflow).toContain("bunx wrangler@4 deploy");
    expect(workflow).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(workflow).toContain("secrets.CLOUDFLARE_ACCOUNT_ID");
    expect(workflow).toContain("vars.VITE_EXTENSION_ID");
    expect(workflow).toContain("00000000-0000-0000-0000-000000000000");
  });
});
