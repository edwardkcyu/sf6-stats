import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSpecs } from "../../../.agents/skills/spec-status/scripts/check-spec-status";

const WORKTREE_ROOT = new URL("../../../", import.meta.url);
const WORKTREE_CWD = Bun.fileURLToPath(WORKTREE_ROOT);

function withTempWorkspace(setup: (rootDir: string) => void, fn: (rootDir: string) => void): void {
  const rootDir = mkdtempSync(join(tmpdir(), "sf6-spec-status-"));
  try {
    mkdirSync(join(rootDir, "spec"), { recursive: true });
    setup(rootDir);
    fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

function writeSpecFile(
  rootDir: string,
  fileName: string,
  options: {
    statusLine?: string;
    progressLine?: string;
    rows?: string[];
  } = {},
): void {
  const statusLine = options.statusLine ?? "> **Spec Status**: ✅ Done";
  const progressLine =
    options.progressLine ?? "> **Spec Progress**: 1 / 1 PRs merged · Last updated: 2026-12-08";
  const rows = options.rows ?? [
    "| PR #1 | Phase 1 | `feat: test` | ✅ Done | [#1](https://github.com/edwardkcyu/sf6-stats/pull/1) (`abc1234`) | Done. |",
  ];

  const content = [
    `# Test Spec`,
    "",
    statusLine,
    progressLine,
    "> **Spec Index**: [spec/README.md](./README.md)",
    "",
    "### Implementation Progress Tracker",
    "",
    "| PR | Scope | Title | Status | Branch / PR | Notes |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...rows,
    "",
  ].join("\n");

  writeFileSync(join(rootDir, "spec", fileName), content, "utf8");
}

function writeRegistryFile(
  rootDir: string,
  options: {
    banner?: string;
    rows?: string[];
  } = {},
): void {
  const banner =
    options.banner ??
    "> **Spec Registry**: 1 / 1 active specs done (1 / 1 tracked PRs merged) · Last updated: 2026-12-08";
  const rows = options.rows ?? [
    "| [`PLAN.md`](./PLAN.md) | Core | ✅ Done | 1 / 1 PRs | 2026-12-08 | Core plan. |",
  ];

  const content = [
    "# Spec Registry",
    "",
    banner,
    "",
    "## Spec Registry",
    "",
    "| Spec | Scope | Status | Progress | Last Updated | Summary |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...rows,
    "",
  ].join("\n");

  writeFileSync(join(rootDir, "spec", "README.md"), content, "utf8");
}

describe("spec-status multi-spec validator", () => {
  test("real repository passes checkSpecs and check-spec-status.sh --json", () => {
    const report = checkSpecs({ rootDir: WORKTREE_CWD });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.registry.computedActiveSpecs).toBeGreaterThanOrEqual(2);
    expect(report.registry.computedDoneSpecs).toBeGreaterThanOrEqual(2);
    expect(report.registry.computedDonePrs).toBeGreaterThanOrEqual(14);
    expect(report.registry.computedTotalPrs).toBeGreaterThanOrEqual(14);

    const proc = Bun.spawnSync(
      ["./.agents/skills/spec-status/scripts/check-spec-status.sh", "--json"],
      {
        cwd: WORKTREE_CWD,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString()) as {
      ok: boolean;
      registry: typeof report.registry;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.registry).toEqual(report.registry);
  });

  test("fails when a spec file is missing from spec/README.md", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md");
        writeSpecFile(rootDir, "EXTRA_PLAN.md");
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(
          report.errors.some((e) => e.includes("Missing registry entry for 'spec/EXTRA_PLAN.md'")),
        ).toBe(true);
      },
    );
  });

  test("fails when Spec Status or Spec Progress banner is missing", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", { statusLine: "" });
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(
          report.errors.some((e) => e.includes("Expected exactly 1 '> **Spec Status**: ...' line")),
        ).toBe(true);
      },
    );

    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", { progressLine: "" });
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(
          report.errors.some((e) =>
            e.includes("Expected exactly 1 '> **Spec Progress**: ...' line"),
          ),
        ).toBe(true);
      },
    );
  });

  test("fails when Spec Progress counts do not match tracker rows", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          progressLine: "> **Spec Progress**: 0 / 1 PRs merged · Last updated: 2026-12-08",
        });
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(report.errors.some((e) => e.includes("Spec Progress mismatch"))).toBe(true);
      },
    );
  });

  test("enforces derived doc status from binary Not Started / Done PR rows", () => {
    // 0 / 1 done with ✅ Done fails (must be ⬜ Not Started)
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          statusLine: "> **Spec Status**: ✅ Done",
          progressLine: "> **Spec Progress**: 0 / 1 PRs merged · Last updated: 2026-12-08",
          rows: ["| PR #1 | Phase 1 | `feat: wip` | ⬜ Not Started | — | Pending. |"],
        });
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(
          report.errors.some((e) =>
            e.includes("Spec has 0 / 1 PR rows '✅ Done', so Spec Status must be '⬜ Not Started'"),
          ),
        ).toBe(true);
      },
    );

    // 1 / 2 done with 🚧 In Progress passes
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          statusLine: "> **Spec Status**: 🚧 In Progress",
          progressLine: "> **Spec Progress**: 1 / 2 PRs merged · Last updated: 2026-12-08",
          rows: [
            "| PR A | Phase 1 | `feat: one` | ✅ Done | feat-one | Done in PR. |",
            "| PR B | Phase 2 | `feat: two` | ⬜ Not Started | — | Pending. |",
          ],
        });
        writeRegistryFile(rootDir, {
          banner:
            "> **Spec Registry**: 0 / 1 active specs done (1 / 2 tracked PRs merged) · Last updated: 2026-12-08",
          rows: [
            "| [`PLAN.md`](./PLAN.md) | Core | 🚧 In Progress | 1 / 2 PRs | 2026-12-08 | Core plan. |",
          ],
        });
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(true);
        expect(report.errors).toEqual([]);
      },
    );

    // 1 / 1 done with 🚧 In Progress fails (must be ✅ Done)
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          statusLine: "> **Spec Status**: 🚧 In Progress",
          progressLine: "> **Spec Progress**: 1 / 1 PRs merged · Last updated: 2026-12-08",
        });
        writeRegistryFile(rootDir, {
          banner:
            "> **Spec Registry**: 0 / 1 active specs done (1 / 1 tracked PRs merged) · Last updated: 2026-12-08",
          rows: [
            "| [`PLAN.md`](./PLAN.md) | Core | 🚧 In Progress | 1 / 1 PRs | 2026-12-08 | Core plan. |",
          ],
        });
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(
          report.errors.some((e) =>
            e.includes("All 1 PR rows are '✅ Done', so Spec Status must be '✅ Done'"),
          ),
        ).toBe(true);
      },
    );
  });

  test("allows Done PR rows without a #N PR reference or commit SHA and rejects legacy row badges", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          rows: ["| PR #1 | Phase 1 | `feat: test` | ✅ Done | feat-branch | Done without PR #. |"],
        });
        writeRegistryFile(rootDir);
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(true);
        expect(report.errors).toEqual([]);
      },
    );

    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md", {
          statusLine: "> **Spec Status**: ⬜ Not Started",
          progressLine: "> **Spec Progress**: 0 / 1 PRs merged · Last updated: 2026-12-08",
          rows: ["| PR #1 | Phase 1 | `feat: test` | 👀 In Review | #1 | Legacy row badge. |"],
        });
        writeRegistryFile(rootDir, {
          banner:
            "> **Spec Registry**: 0 / 1 active specs done (0 / 1 tracked PRs merged) · Last updated: 2026-12-08",
          rows: [
            "| [`PLAN.md`](./PLAN.md) | Core | ⬜ Not Started | 0 / 1 PRs | 2026-12-08 | Core plan. |",
          ],
        });
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(report.errors.some((e) => e.includes("Invalid row status '👀 In Review'"))).toBe(
          true,
        );
      },
    );
  });

  test("fails when spec/README.md row mismatches spec status, progress, or date", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "PLAN.md");
        writeRegistryFile(rootDir, {
          rows: [
            "| [`PLAN.md`](./PLAN.md) | Core | 🚧 In Progress | 0 / 1 PRs | 2026-12-01 | Stale row. |",
          ],
        });
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(false);
        expect(report.errors.some((e) => e.includes("Registry status for 'PLAN.md'"))).toBe(true);
        expect(report.errors.some((e) => e.includes("Registry progress for 'PLAN.md'"))).toBe(true);
        expect(report.errors.some((e) => e.includes("Registry Last Updated for 'PLAN.md'"))).toBe(
          true,
        );
      },
    );
  });

  test("passes for a valid 📝 Draft spec with 0 / 0 PRs merged and HTML-commented example rows", () => {
    withTempWorkspace(
      (rootDir) => {
        writeSpecFile(rootDir, "DRAFT_FEATURE.md", {
          statusLine: "> **Spec Status**: 📝 Draft",
          progressLine:
            "> **Spec Progress**: 0 / 0 PRs merged (scoping) · Last updated: 2026-12-08",
          rows: [
            "<!--",
            "Example PR row when ready to move from 📝 Draft to ⬜ Not Started:",
            "| PR A | Shared + CLI | `feat(cli): ...` | ⬜ Not Started | — | Pending implementation. |",
            "-->",
          ],
        });
        writeRegistryFile(rootDir, {
          banner:
            "> **Spec Registry**: 0 / 1 active specs done (0 / 0 tracked PRs merged) · Last updated: 2026-12-08",
          rows: [
            "| [`DRAFT_FEATURE.md`](./DRAFT_FEATURE.md) | Feature | 📝 Draft | 0 / 0 PRs | 2026-12-08 | Scoping. |",
          ],
        });
      },
      (rootDir) => {
        const report = checkSpecs({ rootDir });
        expect(report.ok).toBe(true);
        expect(report.errors).toEqual([]);
      },
    );
  });
});
