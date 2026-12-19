import { describe, expect, test } from "bun:test";
import patchesJson from "../../../config/patches.json";
import { resolvePatchForTimestamp, type PatchDefinition } from "../src/patches";

const PATCHES = patchesJson as readonly PatchDefinition[];
const DEC_17_2026_UTC = 1797494400; // 2026-12-17T08:00:00Z

describe("config/patches.json and resolvePatchForTimestamp", () => {
  test("defines 15 contiguous, strictly increasing, non-overlapping patch windows", () => {
    expect(PATCHES.length).toBe(15);

    const seenVersions = new Set<string>();
    for (let i = 0; i < PATCHES.length; i += 1) {
      const patch = PATCHES[i]!;
      expect(seenVersions.has(patch.patchVersion)).toBe(false);
      seenVersions.add(patch.patchVersion);

      expect(new Date(patch.startsAt * 1000).toISOString().replace(".000Z", "Z")).toBe(
        patch.startsAtIso,
      );

      if (i < PATCHES.length - 1) {
        expect(patch.endsAt).not.toBeNull();
        expect(patch.endsAtIso).not.toBeNull();
        expect(patch.endsAt!).toBeGreaterThan(patch.startsAt);
        expect(new Date(patch.endsAt! * 1000).toISOString().replace(".000Z", "Z")).toBe(
          patch.endsAtIso!,
        );
        expect(patch.endsAt).toBe(PATCHES[i + 1]!.startsAt);
      } else {
        expect(patch.endsAt).toBeNull();
        expect(patch.endsAtIso).toBeNull();
      }
    }
  });

  test("splits Phase 14 launch patch 4.02 and balance patch 4.02.1 at 2026-12-17T08:00:00Z", () => {
    const p402 = PATCHES.find((p) => p.patchVersion === "4.02");
    const p4021 = PATCHES.find((p) => p.patchVersion === "4.02.1");
    expect(p402?.endsAt).toBe(DEC_17_2026_UTC);
    expect(p4021?.startsAt).toBe(DEC_17_2026_UTC);
    expect(p4021?.startsAtIso).toBe("2026-12-17T08:00:00Z");
    expect(p4021?.endsAt).toBeNull();

    expect(resolvePatchForTimestamp(PATCHES, DEC_17_2026_UTC - 1)?.patchVersion).toBe("4.02");
    expect(resolvePatchForTimestamp(PATCHES, DEC_17_2026_UTC)?.patchVersion).toBe("4.02.1");
    expect(resolvePatchForTimestamp(PATCHES, DEC_17_2026_UTC + 86400 * 30)?.patchVersion).toBe(
      "4.02.1",
    );
  });

  test("resolves launch boundary and returns null before first patch", () => {
    const firstStart = PATCHES[0]!.startsAt;
    expect(resolvePatchForTimestamp(PATCHES, firstStart - 1)).toBeNull();
    expect(resolvePatchForTimestamp(PATCHES, firstStart)?.patchVersion).toBe("1.00");
  });
});
