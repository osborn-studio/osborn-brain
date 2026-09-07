import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import queryResponseSchema from "../../config/query-response.schema.json" with { type: "json" };
import {
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import type { GbrainAdapter, GbrainQueryResult } from "../../src/integrations/gbrain-adapter.ts";
import type { CanonicalContentSnapshot } from "../../src/materialization/markdown-materializer.ts";
import {
  OsbornQueryService,
  type OsbornQueryServiceRequest,
} from "../../src/query/query-service.ts";

const ALPHA = parseCanonicalId("cnt_01J00000000000000000000030");
const BETA = parseCanonicalId("cnt_01J00000000000000000000031");
const validateResponse = new Ajv({ allErrors: true, strict: true }).compile(queryResponseSchema);

function registry(): CanonicalRegistry {
  let value = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId: ALPHA,
    objectType: "source",
    path: "notes/alpha.md",
    slug: "notes/alpha",
    occurredAt: "2026-07-18T12:00:00.000Z",
  });
  value = createCanonicalObject(value, {
    canonicalId: BETA,
    objectType: "source",
    path: "notes/beta.md",
    slug: "notes/beta",
    occurredAt: "2026-07-18T12:01:00.000Z",
  });
  return value;
}

function content(
  canonicalId = ALPHA,
  overrides: Partial<CanonicalContentSnapshot> = {},
): CanonicalContentSnapshot {
  const isAlpha = canonicalId === ALPHA;
  return {
    canonicalId,
    objectType: "source",
    title: isAlpha ? "Query Alpha" : "Query Beta",
    maturity: "seed",
    reviewState: "approved",
    confidence: "high",
    sensitivity: "internal",
    providerPolicy: "local_only",
    effectiveDate: "2026-08-01",
    createdAt: isAlpha ? "2026-07-18T12:00:00.000Z" : "2026-07-18T12:01:00.000Z",
    provenance: [
      {
        sourceEventId: isAlpha
          ? "evt_01J00000000000000000000030"
          : "evt_01J00000000000000000000031",
        channel: "manual",
        sourceUrl: isAlpha ? "fixture://query/alpha" : "fixture://query/beta",
        capturedAt: isAlpha ? "2026-07-18T12:00:00.000Z" : "2026-07-18T12:01:00.000Z",
      },
    ],
    related: [],
    body: isAlpha
      ? "# Query Alpha\n\nThe generated launch date is 2026-08-01."
      : "# Query Beta\n\nThe generated backup date is 2026-08-02.",
    ...overrides,
  };
}

function adapterResult(
  hits: GbrainQueryResult["hits"],
  state: GbrainQueryResult["state"] = "ok",
): GbrainQueryResult {
  return {
    state,
    hits,
    projection_offset: state === "disconnected" ? null : 5,
    required_event_offset: 5,
    detail_code: state === "ok" ? null : `fixture_${state}`,
  };
}

function staticAdapter(result: GbrainQueryResult): GbrainAdapter {
  return {
    async sync() {
      return {
        state: "ok",
        projection_offset: result.projection_offset,
        registry_checksum: null,
        detail_code: null,
      };
    },
    async query() {
      return result;
    },
  };
}

function request(overrides: Partial<OsbornQueryServiceRequest> = {}): OsbornQueryServiceRequest {
  return {
    question: "When is the generated launch date?",
    registry: registry(),
    contents: [content(ALPHA), content(BETA)],
    authorizedCanonicalIds: [ALPHA, BETA],
    snapshot: {
      contentCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      eventOffset: 5,
      projectionBuiltAt: "2026-07-18T12:05:00.000Z",
    },
    traceId: "trc_query_contract",
    ...overrides,
  };
}

const alphaHit = {
  canonical_id: ALPHA,
  path: "notes/alpha.md",
  title: "Query Alpha",
  excerpt: "The generated launch date is 2026-08-01.",
  score: 1,
  source_event_offset: 5,
} as const;

describe("OsbornQueryService", () => {
  it("returns a schema-valid supported extract with a canonical line citation", async () => {
    const service = new OsbornQueryService({ adapter: staticAdapter(adapterResult([alphaHit])) });

    const response = await service.query(request());

    expect(response.answer_state).toBe("supported");
    expect(response.answer).toContain(alphaHit.excerpt);
    expect(response.citations).toHaveLength(1);
    expect(response.citations[0]).toMatchObject({
      canonical_id: ALPHA,
      path: "notes/alpha.md",
      event_time: "2026-08-01",
      mention_time: "2026-07-18T12:00:00.000Z",
      support: "direct",
    });
    expect(response.citations[0]?.anchor).toMatch(/^L\d+-L\d+$/);
    expect(validateResponse(response)).toBe(true);
  });

  it("returns partial only when located evidence is below the declared minimum", async () => {
    const service = new OsbornQueryService({ adapter: staticAdapter(adapterResult([alphaHit])) });

    const response = await service.query(request({ minimumEvidenceCount: 2 }));

    expect(response.answer_state).toBe("partial");
    expect(response.citations).toHaveLength(1);
    expect(response.gaps.join(" ")).toContain("minimum");
    expect(validateResponse(response)).toBe(true);
  });

  it("abstains when retrieval has no locatable support", async () => {
    const service = new OsbornQueryService({ adapter: staticAdapter(adapterResult([])) });

    const response = await service.query(request());

    expect(response).toMatchObject({ answer: "", answer_state: "abstained", citations: [] });
    expect(response.gaps.length).toBeGreaterThan(0);
    expect(validateResponse(response)).toBe(true);
  });

  it("abstains with an explicit freshness gap when the adapter is stale", async () => {
    const service = new OsbornQueryService({
      adapter: staticAdapter(adapterResult([], "stale")),
    });

    const response = await service.query(request());

    expect(response).toMatchObject({ answer_state: "abstained", citations: [] });
    expect(response.gaps.join(" ")).toContain("stale");
    expect(validateResponse(response)).toBe(true);
  });

  it("omits restricted and deleted matches without leaking their content", async () => {
    const deletedRegistry = deleteCanonicalObject(registry(), {
      canonicalId: BETA,
      occurredAt: "2026-07-18T12:02:00.000Z",
    });
    const forbiddenMarker = "FORBIDDEN-MATCH-7VQ";
    const deletedMarker = "DELETED-MATCH-4NZ";
    const service = new OsbornQueryService({
      adapter: staticAdapter(
        adapterResult([
          { ...alphaHit, excerpt: forbiddenMarker },
          {
            canonical_id: BETA,
            path: "notes/beta.md",
            title: "Query Beta",
            excerpt: deletedMarker,
            score: 0.9,
            source_event_offset: 5,
          },
        ]),
      ),
    });

    const response = await service.query(
      request({
        registry: deletedRegistry,
        contents: [
          content(ALPHA, {
            sensitivity: "restricted",
            providerPolicy: "blocked",
            body: `# Query Alpha\n\n${forbiddenMarker}`,
          }),
        ],
      }),
    );
    const serialized = JSON.stringify(response);

    expect(response).toMatchObject({ answer: "", answer_state: "abstained", citations: [] });
    expect(response.gaps.join(" ")).toContain("omitted");
    expect(serialized).not.toContain(forbiddenMarker);
    expect(serialized).not.toContain(deletedMarker);
    expect(validateResponse(response)).toBe(true);
  });
});
