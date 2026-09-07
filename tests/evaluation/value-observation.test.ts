import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import reportSchema from "../../config/value-observation-report.schema.json" with { type: "json" };
import {
  emptyValueObservationSet,
  evaluateValueObservation,
  type ValueObservationDay,
  ValueObservationError,
  type ValueObservationSet,
} from "../../src/evaluation/value-observation.ts";

const validateReport = new Ajv({ allErrors: true, strict: true }).compile(reportSchema);

function cardId(index: number): string {
  return `card_${index.toString(16).padStart(32, "0")}`;
}

function day(index: number, overrides: Partial<ValueObservationDay> = {}): ValueObservationDay {
  const date = new Date(Date.UTC(2026, 6, 1 + index)).toISOString().slice(0, 10);
  const cards = [
    {
      card_id: cardId(index * 2),
      shown_at: `${date}T17:00:00.000Z`,
      positive_action: index % 2 === 0,
      useful: index % 2 === 0,
      irrelevant_or_false_positive: false,
      undo: false,
    },
    ...(index < 6
      ? [
          {
            card_id: cardId(index * 2 + 1),
            shown_at: `${date}T17:01:00.000Z`,
            positive_action: false,
            useful: false,
            irrelevant_or_false_positive: index === 0,
            undo: false,
          },
        ]
      : []),
  ];
  return {
    observation_date: date,
    recorded_at: `${date}T18:00:00.000Z`,
    morning_flow_seconds: 120,
    maintenance_minutes: 2,
    queue: { opening: 1, arrivals: 1, handled: 1, closing: 1 },
    cards,
    ...overrides,
  };
}

function set(observations: readonly ValueObservationDay[]): ValueObservationSet {
  return { ...emptyValueObservationSet(), observations };
}

describe("longitudinal value observation", () => {
  it("returns a schema-valid WAITING decision for zero fabricated evidence", () => {
    const report = evaluateValueObservation(emptyValueObservationSet(), "2026-07-18T20:00:00.000Z");
    expect(report).toMatchObject({
      decision: "WAITING",
      reasons: ["active_days_below_14", "real_cards_below_20"],
      remaining: { active_days: 14, real_cards: 20 },
      integrity: { backdated_records: 0, duplicate_cards: 0 },
    });
    expect(report.metrics.positive_action_rate).toBeNull();
    expect(validateReport(report)).toBe(true);
  });

  it("passes 14 same-day receipts and 20 real-card-shaped observations at fixed thresholds", () => {
    const report = evaluateValueObservation(
      set(Array.from({ length: 14 }, (_, index) => day(index))),
      "2026-07-18T20:00:00.000Z",
    );
    expect(report).toMatchObject({
      decision: "PASS",
      reasons: [],
      metrics: {
        active_days: 14,
        real_cards: 20,
        positive_actions: 7,
        positive_action_rate: 0.35,
        useful_cards: 7,
        usefulness_rate: 0.35,
        irrelevant_or_false_positive_rate: 0.05,
        undo_rate: 0,
        median_morning_flow_seconds: 120,
        maximum_weekly_queue_net_growth: 0,
      },
    });
    expect(validateReport(report)).toBe(true);
  });

  it("stops after a complete window when positive action, noise, or maintenance crosses a stop line", () => {
    const observations = Array.from({ length: 14 }, (_, index) =>
      day(index, {
        maintenance_minutes: index < 12 ? 7 : 0,
        cards: day(index).cards.map((card) => ({
          ...card,
          positive_action: false,
          useful: false,
          irrelevant_or_false_positive: true,
        })),
      }),
    );
    const report = evaluateValueObservation(set(observations), "2026-07-18T20:00:00.000Z");
    expect(report.decision).toBe("STOP");
    expect(report.reasons).toContain("hard_stop_positive_action_below_0.20");
    expect(report.reasons).toContain("hard_stop_noise_above_0.60");
    expect(report.reasons).toContain("hard_stop_maintenance_above_30m");
    expect(validateReport(report)).toBe(true);
  });

  it("rejects backdated, duplicate-card, and unreconciled queue evidence", () => {
    const first = day(0);
    const second = day(1);
    const firstCard = first.cards[0];
    const secondCard = second.cards[0];
    if (!firstCard || !secondCard) throw new Error("Missing value-observation test card");
    expect(() =>
      evaluateValueObservation(
        set([
          first,
          {
            ...second,
            recorded_at: "2026-07-03T18:00:00.000Z",
            cards: [{ ...secondCard, card_id: firstCard.card_id }],
            queue: { opening: 0, arrivals: 1, handled: 0, closing: 0 },
          },
        ]),
        "2026-07-18T20:00:00.000Z",
      ),
    ).toThrow(ValueObservationError);
  });
});
