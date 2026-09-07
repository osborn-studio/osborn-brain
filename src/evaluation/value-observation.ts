import Ajv from "ajv";

import observationSetSchema from "../../config/value-observation-set.schema.json" with {
  type: "json",
};

export interface ValueObservationCard {
  readonly card_id: string;
  readonly shown_at: string;
  readonly positive_action: boolean;
  readonly useful: boolean;
  readonly irrelevant_or_false_positive: boolean;
  readonly undo: boolean;
}

export interface ValueObservationDay {
  readonly observation_date: string;
  readonly recorded_at: string;
  readonly morning_flow_seconds: number;
  readonly maintenance_minutes: number;
  readonly queue: {
    readonly opening: number;
    readonly arrivals: number;
    readonly handled: number;
    readonly closing: number;
  };
  readonly cards: readonly ValueObservationCard[];
}

export interface ValueObservationSet {
  readonly schema_version: "osborn-value-observation-v1";
  readonly data_origin: "real";
  readonly receipt_mode: "same_day";
  readonly time_zone: "America/Los_Angeles";
  readonly observations: readonly ValueObservationDay[];
}

export type ValueObservationDecision = "WAITING" | "PASS" | "ITERATE" | "STOP";
export type ValueObservationReason =
  | "active_days_below_14"
  | "hard_stop_maintenance_above_30m"
  | "hard_stop_noise_above_0.60"
  | "hard_stop_positive_action_below_0.20"
  | "irrelevant_or_false_positive_above_0.50"
  | "morning_flow_above_180s"
  | "positive_action_below_0.30"
  | "real_cards_below_20"
  | "undo_above_0.05"
  | "usefulness_below_0.35"
  | "weekly_queue_growth_above_3";

export interface ValueObservationReport {
  readonly schema_version: "osborn-value-observation-report-v1";
  readonly decision: ValueObservationDecision;
  readonly reasons: readonly ValueObservationReason[];
  readonly metrics: {
    readonly active_days: number;
    readonly real_cards: number;
    readonly positive_actions: number;
    readonly positive_action_rate: number | null;
    readonly useful_cards: number;
    readonly usefulness_rate: number | null;
    readonly irrelevant_or_false_positive_cards: number;
    readonly irrelevant_or_false_positive_rate: number | null;
    readonly undo_cards: number;
    readonly undo_rate: number | null;
    readonly median_morning_flow_seconds: number | null;
    readonly maximum_weekly_queue_net_growth: number | null;
    readonly maximum_weekly_maintenance_minutes: number | null;
    readonly maximum_consecutive_maintenance_weeks_above_30: number;
    readonly first_observation_date: string | null;
    readonly last_observation_date: string | null;
  };
  readonly remaining: { readonly active_days: number; readonly real_cards: number };
  readonly thresholds: typeof VALUE_OBSERVATION_THRESHOLDS;
  readonly integrity: {
    readonly data_origin: "real";
    readonly receipt_mode: "same_day";
    readonly time_zone: "America/Los_Angeles";
    readonly backdated_records: 0;
    readonly duplicate_cards: 0;
  };
}

export const VALUE_OBSERVATION_THRESHOLDS = {
  minimum_active_days: 14,
  minimum_real_cards: 20,
  minimum_positive_action_rate: 0.3,
  minimum_usefulness_rate: 0.35,
  maximum_irrelevant_or_false_positive_rate: 0.5,
  maximum_undo_rate: 0.05,
  maximum_median_morning_flow_seconds: 180,
  maximum_weekly_queue_net_growth: 3,
  hard_stop_positive_action_rate_below: 0.2,
  hard_stop_noise_rate_above: 0.6,
  hard_stop_weekly_maintenance_minutes_above: 30,
  hard_stop_minimum_consecutive_maintenance_weeks: 2,
} as const;

export class ValueObservationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid value observation evidence: ${issues.join("; ")}`);
    this.name = "ValueObservationError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateSet = ajv.compile<ValueObservationSet>(observationSetSchema);

export function emptyValueObservationSet(): ValueObservationSet {
  return {
    schema_version: "osborn-value-observation-v1",
    data_origin: "real",
    receipt_mode: "same_day",
    time_zone: "America/Los_Angeles",
    observations: [],
  };
}

export async function loadValueObservationSet(
  filePath: string,
  now: string = new Date().toISOString(),
): Promise<ValueObservationSet> {
  let value: unknown;
  try {
    value = JSON.parse(await Bun.file(filePath).text());
  } catch {
    throw new ValueObservationError(["observation file is missing or invalid JSON"]);
  }
  validateValueObservationSet(value, now);
  return value;
}

export function validateValueObservationSet(
  value: unknown,
  now: string = new Date().toISOString(),
): asserts value is ValueObservationSet {
  if (!validateSet(value)) {
    throw new ValueObservationError([ajv.errorsText(validateSet.errors, { separator: "; " })]);
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new ValueObservationError(["evaluator now is invalid"]);
  const issues: string[] = [];
  const dates = new Set<string>();
  const cardIds = new Set<string>();
  for (const day of value.observations) {
    if (dates.has(day.observation_date)) issues.push(`${day.observation_date}: duplicate day`);
    dates.add(day.observation_date);
    const recordedMs = Date.parse(day.recorded_at);
    if (!Number.isFinite(recordedMs) || recordedMs > nowMs) {
      issues.push(`${day.observation_date}: invalid or future receipt`);
    }
    if (dateInTimeZone(day.recorded_at, value.time_zone) !== day.observation_date) {
      issues.push(`${day.observation_date}: receipt was not recorded on the observation day`);
    }
    if (day.queue.opening + day.queue.arrivals - day.queue.handled !== day.queue.closing) {
      issues.push(`${day.observation_date}: queue arithmetic does not reconcile`);
    }
    for (const card of day.cards) {
      if (cardIds.has(card.card_id)) issues.push(`${card.card_id}: duplicate card`);
      cardIds.add(card.card_id);
      const shownMs = Date.parse(card.shown_at);
      if (
        !Number.isFinite(shownMs) ||
        shownMs > recordedMs ||
        dateInTimeZone(card.shown_at, value.time_zone) !== day.observation_date
      ) {
        issues.push(`${card.card_id}: shown time is outside its same-day receipt`);
      }
    }
  }
  if (issues.length > 0) throw new ValueObservationError(issues);
}

export function evaluateValueObservation(
  value: ValueObservationSet,
  now: string = new Date().toISOString(),
): ValueObservationReport {
  validateValueObservationSet(value, now);
  const days = [...value.observations].sort((left, right) =>
    compareText(left.observation_date, right.observation_date),
  );
  const cards = days.flatMap((day) => day.cards);
  const positiveActions = cards.filter((card) => card.positive_action).length;
  const usefulCards = cards.filter((card) => card.useful).length;
  const noisyCards = cards.filter((card) => card.irrelevant_or_false_positive).length;
  const undoCards = cards.filter((card) => card.undo).length;
  const weekly = weeklyMetrics(days);
  const metrics: ValueObservationReport["metrics"] = {
    active_days: days.length,
    real_cards: cards.length,
    positive_actions: positiveActions,
    positive_action_rate: rate(positiveActions, cards.length),
    useful_cards: usefulCards,
    usefulness_rate: rate(usefulCards, cards.length),
    irrelevant_or_false_positive_cards: noisyCards,
    irrelevant_or_false_positive_rate: rate(noisyCards, cards.length),
    undo_cards: undoCards,
    undo_rate: rate(undoCards, cards.length),
    median_morning_flow_seconds: median(days.map((day) => day.morning_flow_seconds)),
    maximum_weekly_queue_net_growth:
      weekly.length === 0 ? null : Math.max(...weekly.map((item) => item.queueGrowth)),
    maximum_weekly_maintenance_minutes:
      weekly.length === 0 ? null : Math.max(...weekly.map((item) => item.maintenanceMinutes)),
    maximum_consecutive_maintenance_weeks_above_30: maximumConsecutiveMaintenanceWeeks(weekly),
    first_observation_date: days[0]?.observation_date ?? null,
    last_observation_date: days.at(-1)?.observation_date ?? null,
  };
  const reasons = reasonsFor(metrics);
  const complete =
    metrics.active_days >= VALUE_OBSERVATION_THRESHOLDS.minimum_active_days &&
    metrics.real_cards >= VALUE_OBSERVATION_THRESHOLDS.minimum_real_cards;
  const hardStop = reasons.some((reason) => reason.startsWith("hard_stop_"));
  const decision: ValueObservationDecision = !complete
    ? "WAITING"
    : hardStop
      ? "STOP"
      : reasons.length === 0
        ? "PASS"
        : "ITERATE";
  return {
    schema_version: "osborn-value-observation-report-v1",
    decision,
    reasons,
    metrics,
    remaining: {
      active_days: Math.max(0, VALUE_OBSERVATION_THRESHOLDS.minimum_active_days - days.length),
      real_cards: Math.max(0, VALUE_OBSERVATION_THRESHOLDS.minimum_real_cards - cards.length),
    },
    thresholds: VALUE_OBSERVATION_THRESHOLDS,
    integrity: {
      data_origin: value.data_origin,
      receipt_mode: value.receipt_mode,
      time_zone: value.time_zone,
      backdated_records: 0,
      duplicate_cards: 0,
    },
  };
}

function reasonsFor(metrics: ValueObservationReport["metrics"]): ValueObservationReason[] {
  const reasons: ValueObservationReason[] = [];
  if (metrics.active_days < VALUE_OBSERVATION_THRESHOLDS.minimum_active_days) {
    reasons.push("active_days_below_14");
  }
  if (metrics.real_cards < VALUE_OBSERVATION_THRESHOLDS.minimum_real_cards) {
    reasons.push("real_cards_below_20");
  }
  if (metrics.positive_action_rate !== null) {
    if (metrics.positive_action_rate < VALUE_OBSERVATION_THRESHOLDS.minimum_positive_action_rate) {
      reasons.push("positive_action_below_0.30");
    }
    if (
      metrics.positive_action_rate <
      VALUE_OBSERVATION_THRESHOLDS.hard_stop_positive_action_rate_below
    ) {
      reasons.push("hard_stop_positive_action_below_0.20");
    }
  }
  if (
    metrics.usefulness_rate !== null &&
    metrics.usefulness_rate < VALUE_OBSERVATION_THRESHOLDS.minimum_usefulness_rate
  ) {
    reasons.push("usefulness_below_0.35");
  }
  if (metrics.irrelevant_or_false_positive_rate !== null) {
    if (
      metrics.irrelevant_or_false_positive_rate >
      VALUE_OBSERVATION_THRESHOLDS.maximum_irrelevant_or_false_positive_rate
    ) {
      reasons.push("irrelevant_or_false_positive_above_0.50");
    }
    if (
      metrics.irrelevant_or_false_positive_rate >
      VALUE_OBSERVATION_THRESHOLDS.hard_stop_noise_rate_above
    ) {
      reasons.push("hard_stop_noise_above_0.60");
    }
  }
  if (
    metrics.undo_rate !== null &&
    metrics.undo_rate > VALUE_OBSERVATION_THRESHOLDS.maximum_undo_rate
  ) {
    reasons.push("undo_above_0.05");
  }
  if (
    metrics.median_morning_flow_seconds !== null &&
    metrics.median_morning_flow_seconds >
      VALUE_OBSERVATION_THRESHOLDS.maximum_median_morning_flow_seconds
  ) {
    reasons.push("morning_flow_above_180s");
  }
  if (
    metrics.maximum_weekly_queue_net_growth !== null &&
    metrics.maximum_weekly_queue_net_growth >
      VALUE_OBSERVATION_THRESHOLDS.maximum_weekly_queue_net_growth
  ) {
    reasons.push("weekly_queue_growth_above_3");
  }
  if (
    metrics.maximum_consecutive_maintenance_weeks_above_30 >=
    VALUE_OBSERVATION_THRESHOLDS.hard_stop_minimum_consecutive_maintenance_weeks
  ) {
    reasons.push("hard_stop_maintenance_above_30m");
  }
  return reasons;
}

function maximumConsecutiveMaintenanceWeeks(
  weekly: readonly { readonly week: string; readonly maintenanceMinutes: number }[],
): number {
  let maximum = 0;
  let current = 0;
  let priorWeek: string | null = null;
  for (const item of weekly) {
    const above =
      item.maintenanceMinutes >
      VALUE_OBSERVATION_THRESHOLDS.hard_stop_weekly_maintenance_minutes_above;
    const adjacent =
      priorWeek !== null &&
      Date.parse(`${item.week}T00:00:00.000Z`) - Date.parse(`${priorWeek}T00:00:00.000Z`) ===
        7 * 86_400_000;
    current = above ? (adjacent ? current + 1 : 1) : 0;
    maximum = Math.max(maximum, current);
    priorWeek = item.week;
  }
  return maximum;
}

function weeklyMetrics(days: readonly ValueObservationDay[]): readonly {
  readonly week: string;
  readonly queueGrowth: number;
  readonly maintenanceMinutes: number;
}[] {
  const byWeek = new Map<string, { queueGrowth: number; maintenanceMinutes: number }>();
  for (const day of days) {
    const week = mondayFor(day.observation_date);
    const current = byWeek.get(week) ?? { queueGrowth: 0, maintenanceMinutes: 0 };
    current.queueGrowth += day.queue.closing - day.queue.opening;
    current.maintenanceMinutes += day.maintenance_minutes;
    byWeek.set(week, current);
  }
  return [...byWeek.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([week, metrics]) => ({ week, ...metrics }));
}

function mondayFor(date: string): string {
  const instant = new Date(`${date}T12:00:00.000Z`);
  const day = instant.getUTCDay();
  instant.setUTCDate(instant.getUTCDate() - (day === 0 ? 6 : day - 1));
  return instant.toISOString().slice(0, 10);
}

function dateInTimeZone(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "invalid";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : Math.round((numerator / denominator) * 10_000) / 10_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const right = sorted[middle];
  if (right === undefined) return null;
  if (sorted.length % 2 === 1) return right;
  const left = sorted[middle - 1];
  return left === undefined ? null : (left + right) / 2;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
