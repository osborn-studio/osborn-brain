import { describe, expect, it } from "bun:test";
import path from "node:path";

import {
  FROZEN_GBRAIN_COMMIT,
  FROZEN_GBRAIN_VERSION,
  resolveFrozenGbrainUpstreamPath,
  validateFrozenGbrainIdentity,
} from "../../src/integrations/gbrain-upstream.ts";

describe("frozen gbrain upstream", () => {
  it("resolves the accepted dependency inside the project instead of volatile temporary storage", () => {
    const projectRoot = "/Volumes/TEST/Osborn-brain";

    expect(resolveFrozenGbrainUpstreamPath({ projectRoot })).toBe(
      path.join(projectRoot, "vendor", "gbrain"),
    );
  });

  it("accepts an explicit absolute override but rejects temporary, relative, and root paths", () => {
    expect(
      resolveFrozenGbrainUpstreamPath({
        projectRoot: "/Volumes/TEST/Osborn-brain",
        override: "/opt/osborn/gbrain-f72de979",
      }),
    ).toBe("/opt/osborn/gbrain-f72de979");

    for (const override of ["relative/gbrain", "/", "/tmp/gbrain"]) {
      expect(() =>
        resolveFrozenGbrainUpstreamPath({
          projectRoot: "/Volumes/TEST/Osborn-brain",
          override,
        }),
      ).toThrow();
    }
  });

  it("accepts only the pinned clean commit and version", () => {
    expect(
      validateFrozenGbrainIdentity({
        commit: FROZEN_GBRAIN_COMMIT,
        version: FROZEN_GBRAIN_VERSION,
        status: "",
      }),
    ).toEqual({ commit: FROZEN_GBRAIN_COMMIT, version: FROZEN_GBRAIN_VERSION });

    expect(() =>
      validateFrozenGbrainIdentity({
        commit: "0".repeat(40),
        version: FROZEN_GBRAIN_VERSION,
        status: "",
      }),
    ).toThrow("commit");
    expect(() =>
      validateFrozenGbrainIdentity({
        commit: FROZEN_GBRAIN_COMMIT,
        version: "0.0.0",
        status: "",
      }),
    ).toThrow("version");
    expect(() =>
      validateFrozenGbrainIdentity({
        commit: FROZEN_GBRAIN_COMMIT,
        version: FROZEN_GBRAIN_VERSION,
        status: "M package.json",
      }),
    ).toThrow("dirty");
  });
});
