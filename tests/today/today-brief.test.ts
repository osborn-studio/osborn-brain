import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import todayBriefSchema from "../../config/today-brief-result.schema.json" with { type: "json" };
import {
  type CanonicalId,
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import {
  generateTodayBrief,
  type TodayBriefCandidate,
  type TodayBriefInput,
} from "../../src/today/today-brief.ts";

const ONE = parseCanonicalId("cnt_01J30000000000000000000001");
const TWO = parseCanonicalId("cnt_01J30000000000000000000002");
const THREE = parseCanonicalId("cnt_01J30000000000000000000003");
const FOUR = parseCanonicalId("cnt_01J30000000000000000000004");
const FIVE = parseCanonicalId("cnt_01J30000000000000000000005");
const IDS = [ONE, TWO, THREE, FOUR, FIVE] as const;
const validate = new Ajv({ allErrors: true, strict: true }).compile(todayBriefSchema);

function registry(): CanonicalRegistry {
  let value = createEmptyCanonicalRegistry();
  IDS.forEach((canonicalId, index) => {
    value = createCanonicalObject(value, {
      canonicalId,
      objectType: "decision",
      path: `decisions/today-${index + 1}.md`,
      slug: `decisions/today-${index + 1}`,
      occurredAt: `2026-07-${String(10 + index).padStart(2, "0")}T08:00:00.000Z`,
    });
  });
  return value;
}

function common(canonicalId: CanonicalId, index: number) {
  return {
    canonicalId,
    title: `Synthetic Today ${index}`,
    path: `decisions/today-${index}.md`,
    sensitivity: "internal" as const,
    provenance: [
      {
        sourceEventId: `evt_01J3000000000000000000000${index}`,
        sourceUrl: `fixture://today/p1/${index}`,
        capturedAt: `2026-07-${String(10 + index).padStart(2, "0")}T08:00:00.000Z`,
      },
    ],
  };
}

function candidates(): TodayBriefCandidate[] {
  return [
    {
      ...common(ONE, 1),
      category: "forgotten",
      kind: "explicit_reminder",
      remindAt: "2026-07-20T08:00:00.000Z",
    },
    {
      ...common(TWO, 2),
      category: "contradiction",
      kind: "verified_contradiction",
      detectedAt: "2026-07-17T09:00:00.000Z",
      severity: "high",
      verified: true,
    },
    {
      ...common(THREE, 3),
      category: "gap",
      kind: "evidence_gap",
      detectedAt: "2026-07-17T10:00:00.000Z",
      dueAt: "2026-07-18T18:00:00.000Z",
      actionable: true,
      timeCritical: true,
    },
  ];
}

function input(overrides: Partial<TodayBriefInput> = {}): TodayBriefInput {
  return {
    now: "2026-07-18T12:00:00.000Z",
    sourceEventOffset: 80,
    registry: registry(),
    authorizedCanonicalIds: IDS,
    candidates: candidates(),
    cardBudget: 3,
    ...overrides,
  };
}

describe("generateTodayBrief", () => {
  it("emits at most one grounded card per category and at most three total", () => {
    const secondForgotten: TodayBriefCandidate = {
      ...common(FOUR, 4),
      category: "forgotten",
      kind: "explicit_reminder",
      remindAt: "2026-07-21T08:00:00.000Z",
    };
    const result = generateTodayBrief(input({ candidates: [...candidates(), secondForgotten] }));

    expect(result.state).toBe("brief");
    expect(result.cards).toHaveLength(3);
    expect(result.cards.map((card) => card.category)).toEqual([
      "gap",
      "contradiction",
      "forgotten",
    ]);
    expect(new Set(result.cards.map((card) => card.category)).size).toBe(3);
    expect(result.decision).toMatchObject({ budget: 3, eligible: 4, selected: 3 });
    expect(validate(result)).toBe(true);
  });

  it("deterministically displaces forgotten with a time-critical gap and high contradiction", () => {
    const forward = generateTodayBrief(input({ cardBudget: 2 }));
    const reverse = generateTodayBrief(
      input({ cardBudget: 2, candidates: candidates().reverse() }),
    );

    expect(forward.cards.map((card) => card.category)).toEqual(["gap", "contradiction"]);
    expect(reverse.cards.map((card) => card.card_id)).toEqual(
      forward.cards.map((card) => card.card_id),
    );
    expect(forward.decision.omitted_by_budget).toEqual({ forgotten: 1 });
    expect(forward.decision.displacements).toEqual([
      {
        displaced_category: "forgotten",
        reason_code: "time_critical_gap_before_forgotten",
        selected_card_id: requireCardId(forward, 0),
      },
      {
        displaced_category: "forgotten",
        reason_code: "high_severity_contradiction_before_forgotten",
        selected_card_id: requireCardId(forward, 1),
      },
    ]);
  });

  it("uses zero through three as an explicit budget and never creates filler", () => {
    const disabled = generateTodayBrief(input({ cardBudget: 0 }));
    const noEligible = generateTodayBrief(input({ candidates: [], cardBudget: 3 }));
    const one = generateTodayBrief(input({ candidates: [requireCandidate(0)], cardBudget: 3 }));

    expect(disabled).toMatchObject({ state: "empty", cards: [], decision: { selected: 0 } });
    expect(noEligible).toMatchObject({ state: "empty", cards: [], decision: { eligible: 0 } });
    expect(one).toMatchObject({ state: "brief", decision: { selected: 1 } });
    expect(one.cards).toHaveLength(1);
    expect(validate(disabled)).toBe(true);
    expect(validate(noEligible)).toBe(true);
  });

  it("filters unauthorized, deleted, restricted, unverified, and non-actionable candidates", () => {
    const deleted = deleteCanonicalObject(registry(), {
      canonicalId: THREE,
      occurredAt: "2026-07-18T12:00:00.000Z",
    });
    const unverified: TodayBriefCandidate = {
      ...(requireCandidate(1) as Extract<TodayBriefCandidate, { category: "contradiction" }>),
      verified: false,
    };
    const nonActionable: TodayBriefCandidate = {
      ...(requireCandidate(2) as Extract<TodayBriefCandidate, { category: "gap" }>),
      actionable: false,
    };
    const restricted: TodayBriefCandidate = {
      ...requireCandidate(0),
      sensitivity: "restricted",
    };

    expect(
      generateTodayBrief(input({ registry: deleted })).cards.map((card) => card.category),
    ).toEqual(["contradiction", "forgotten"]);
    expect(generateTodayBrief(input({ authorizedCanonicalIds: [] })).state).toBe("empty");
    expect(
      generateTodayBrief(input({ candidates: [unverified, nonActionable, restricted] })).state,
    ).toBe("empty");
  });

  it("excludes card identities already shown on an earlier local day before ranking", () => {
    const first = generateTodayBrief(input({ cardBudget: 1 }));
    const firstCardId = requireCardId(first, 0);
    const next = generateTodayBrief(input({ cardBudget: 1 }), {
      excludedCardIds: new Set([firstCardId]),
    });

    expect(next.cards).toHaveLength(1);
    expect(next.cards[0]?.card_id).not.toBe(firstCardId);
    expect(next.cards[0]?.category).toBe("contradiction");
  });
});

function requireCandidate(index: number): TodayBriefCandidate {
  const candidate = candidates()[index];
  if (!candidate) throw new Error(`Missing test candidate ${index}`);
  return candidate;
}

function requireCardId(result: ReturnType<typeof generateTodayBrief>, index: number): string {
  const card = result.cards[index];
  if (!card) throw new Error(`Missing test card ${index}`);
  return card.card_id;
}
