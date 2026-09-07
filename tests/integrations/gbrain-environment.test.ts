import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";

import { resolveIsolatedGbrainHome } from "../../src/integrations/gbrain-environment.ts";

describe("resolveIsolatedGbrainHome", () => {
  it("accepts an absolute temporary canary directory", () => {
    expect(resolveIsolatedGbrainHome("/tmp/osborn-brain-gbrain-canary")).toBe(
      "/tmp/osborn-brain-gbrain-canary",
    );
  });

  it("rejects the user's global gbrain home", () => {
    expect(() => resolveIsolatedGbrainHome(path.join(os.homedir(), ".gbrain"))).toThrow(
      "Refusing global gbrain home",
    );
    expect(() => resolveIsolatedGbrainHome(path.join(os.homedir(), ".gbrain", "adapter"))).toThrow(
      "Refusing global gbrain home",
    );
  });

  it("rejects every other target inside the user's home", () => {
    expect(() => resolveIsolatedGbrainHome(path.join(os.homedir(), "runtime", "gbrain"))).toThrow(
      "Refusing GBRAIN_HOME inside user home",
    );
  });

  it("rejects relative and filesystem-root targets", () => {
    expect(() => resolveIsolatedGbrainHome(".runtime/gbrain")).toThrow(
      "GBRAIN_HOME must be absolute",
    );
    expect(() => resolveIsolatedGbrainHome("/")).toThrow("Refusing broad GBRAIN_HOME");
  });
});
