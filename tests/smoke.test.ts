import { describe, expect, it } from "bun:test";

import { getProjectInfo } from "../src/project-info.ts";

describe("getProjectInfo", () => {
  it("reports the OSBORN Brain project identity and Gate A-safe P0b phase", () => {
    expect(getProjectInfo()).toEqual({
      name: "OSBORN Brain",
      phase: "p0b",
      sensitiveSourcesEnabled: false,
    });
  });
});
