import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  CANARY_POSTGRES_IMAGE,
  createDockerCanaryProjectName,
  validateDockerCanaryCompose,
} from "../../src/integrations/docker-postgres-canary.ts";

const composePath = resolve(import.meta.dir, "../../compose.canary.yml");

describe("Docker Postgres canary contract", () => {
  test("pins the exact pgvector image digest and uses disposable storage", () => {
    const compose = readFileSync(composePath, "utf8");

    expect(CANARY_POSTGRES_IMAGE).toBe(
      "pgvector/pgvector:pg16@sha256:1d533553fefe4f12e5d80c7b80622ba0c382abb5758856f52983d8789179f0fb",
    );
    expect(validateDockerCanaryCompose(compose)).toEqual([]);
  });

  test("generates a unique, Compose-safe project name", () => {
    const first = createDockerCanaryProjectName("alpha-seed");
    const second = createDockerCanaryProjectName("beta-seed");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^osborn-brain-canary-[a-z0-9-]+$/);
    expect(second).toMatch(/^osborn-brain-canary-[a-z0-9-]+$/);
  });

  test("rejects a Compose definition with persistent storage", () => {
    const unsafe = `
services:
  postgres:
    image: ${CANARY_POSTGRES_IMAGE}
    ports:
      - "5432:5432"
    volumes:
      - brain-data:/var/lib/postgresql/data
volumes:
  brain-data: {}
`;

    expect(validateDockerCanaryCompose(unsafe)).toContain("persistent volumes are forbidden");
  });

  test("rejects an additional publicly exposed port", () => {
    const loopbackPort = `      - "127.0.0.1:\${OSBORN_BRAIN_CANARY_PORT:?set OSBORN_BRAIN_CANARY_PORT}:5432"`;
    const compose = readFileSync(composePath, "utf8").replace(
      loopbackPort,
      `${loopbackPort}\n      - "5432:5432"`,
    );

    expect(validateDockerCanaryCompose(compose)).toContain(
      "Postgres must expose exactly one required random port on loopback only",
    );
  });
});
