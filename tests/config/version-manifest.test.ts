import { describe, expect, it } from "bun:test";

import {
  redactVersionManifest,
  type VersionManifest,
  validateVersionManifest,
} from "../../src/config/version-manifest.ts";

const validManifest = {
  manifestVersion: 1,
  project: {
    commit: "9fb32cc330f00000000000000000000000000000",
    version: "0.1.0",
  },
  gbrain: {
    commit: "657f3112e614e4a9301b1e743831806ce14cb673",
    dirty: true,
    source: "local-fork",
    version: "0.20.4",
  },
  schemaPack: {
    hash: "unknown",
    name: "unresolved",
  },
  storage: {
    engine: "unresolved",
    imageDigest: "unknown",
  },
  runtime: {
    bunVersion: "1.3.13",
  },
  models: {
    embedding: {
      dimension: null,
      id: "unknown",
    },
    reranker: {
      id: "unknown",
    },
  },
} satisfies VersionManifest;

describe("version manifest", () => {
  it("accepts an explicit manifest without invented dependency values", () => {
    expect(validateVersionManifest(validManifest)).toEqual(validManifest);
  });

  it("rejects unknown fields that could carry secrets", () => {
    const secretBearingManifest = {
      ...validManifest,
      gbrain: {
        ...validManifest.gbrain,
        apiKey: "should-never-be-stored",
      },
    };

    expect(() => validateVersionManifest(secretBearingManifest)).toThrow(
      "Invalid version manifest",
    );
  });

  it("redacts secret-like keys in diagnostic objects", () => {
    expect(
      redactVersionManifest({
        databaseUrl: "postgres://private",
        nested: { token: "private", version: "1" },
      }),
    ).toEqual({
      databaseUrl: "<redacted>",
      nested: { token: "<redacted>", version: "1" },
    });
  });
});
