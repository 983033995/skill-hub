import { describe, expect, it } from "vitest";
import {
  detectConflicts,
  effectiveSkillScope,
  mergeSkillMetas,
  selectPreferredSkill,
} from "./conflict.js";
import type { SkillMeta } from "./types.js";

function meta(partial: Partial<SkillMeta> & Pick<SkillMeta, "name" | "hash" | "path">): SkillMeta {
  return {
    description: "d",
    mtimeMs: 1,
    ...partial,
  };
}

describe("detectConflicts / mergeSkillMetas", () => {
  it("detects same name different hash", () => {
    const conflicts = detectConflicts([
      meta({ name: "pdf", hash: "sha256:a", path: "/a/pdf", agentsPresent: ["wb"] }),
      meta({ name: "pdf", hash: "sha256:b", path: "/b/pdf", agentsPresent: ["cursor"] }),
      meta({ name: "ui", hash: "sha256:c", path: "/a/ui" }),
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.name).toBe("pdf");
    expect(conflicts[0]!.variants).toHaveLength(2);
    expect(conflicts[0]!.winner?.provenance?.scope).toBe("user");
    expect(conflicts[0]!.winnerReason).toContain("project > workspace > user");
  });

  it("merges agents for same hash", () => {
    const merged = mergeSkillMetas([
      meta({ name: "pdf", hash: "sha256:a", path: "/a/pdf", agentsPresent: ["wb"] }),
      meta({ name: "pdf", hash: "sha256:a", path: "/a/pdf", agentsPresent: ["cursor"] }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.agentsPresent).toEqual(["cursor", "wb"]);
  });

  it("prefers the most specific scope deterministically", () => {
    const skills = [
      meta({
        name: "pdf",
        hash: "sha256:user",
        path: "/user/pdf",
        provenance: { scope: "user", sourceRef: "/user" },
      }),
      meta({
        name: "pdf",
        hash: "sha256:project",
        path: "/project/pdf",
        provenance: { scope: "project", sourceRef: "/project" },
      }),
    ];
    expect(selectPreferredSkill(skills)?.hash).toBe("sha256:project");
    expect(effectiveSkillScope(skills[0]!)).toBe("user");
  });

  it("prefers an unarchived variant regardless of scope, order or matching hashes", () => {
    const active = meta({
      name: "pdf",
      hash: "sha256:active",
      path: "/user/pdf",
      provenance: { status: "active" },
    });
    const archived = meta({
      name: "pdf",
      hash: "sha256:old",
      path: "/project/pdf",
      provenance: { scope: "project", status: "archived" },
    });
    for (const variants of [
      [active, archived],
      [archived, active],
    ]) {
      expect(selectPreferredSkill(variants)).toBe(active);
      expect(detectConflicts(variants)[0]?.winner?.path).toBe(active.path);
      expect(
        mergeSkillMetas(variants.map((variant) => ({ ...variant, hash: "sha256:same" }))),
      ).toMatchObject([{ path: active.path, provenance: { status: "active" } }]);
    }
  });
});
