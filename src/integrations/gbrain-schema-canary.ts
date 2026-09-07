import { OSBORN_CANONICAL_TYPES, type OsbornCanonicalType } from "../schema/osborn-core-pack.ts";

export type SchemaTypeCounts = Readonly<Record<OsbornCanonicalType, number>>;

export const OSBORN_SCHEMA_CANARY_TYPE_COUNTS: SchemaTypeCounts = {
  company: 1,
  daily: 2,
  decision: 10,
  evidence: 5,
  person: 6,
  source: 2,
  thesis: 5,
  verbatim: 10,
};

export interface GbrainSchemaCanaryEvidence {
  readonly applyTotal: number;
  readonly canonicalFixtureCount: number;
  readonly configDowngradedTo: string;
  readonly dataSnapshotRestored: boolean;
  readonly dryRunTotal: number;
  readonly fixtureHashesUnchanged: boolean;
  readonly generatedProbeCount: number;
  readonly idempotentApplyTotal: number;
  readonly lintErrors: number;
  readonly lintWarnings: number;
  readonly manifestValid: boolean;
  readonly packSourceUnchanged: boolean;
  readonly packIdentity: string;
  readonly productionConfigUnchanged: boolean;
  readonly typeCounts: SchemaTypeCounts;
}

export interface GbrainSchemaCanaryCheck {
  readonly actual: unknown;
  readonly expected: unknown;
  readonly id: string;
  readonly passed: boolean;
}

export interface GbrainSchemaCanaryDecision {
  readonly checks: readonly GbrainSchemaCanaryCheck[];
  readonly schema_version: 1;
  readonly status: "FAIL" | "PASS";
}

export function evaluateGbrainSchemaCanary(
  evidence: GbrainSchemaCanaryEvidence,
): GbrainSchemaCanaryDecision {
  const checks: GbrainSchemaCanaryCheck[] = [
    check("manifest_validate", evidence.manifestValid, true),
    check("lint_errors", evidence.lintErrors, 0),
    check("lint_warnings", evidence.lintWarnings, 0),
    check("canonical_fixture_scope", evidence.canonicalFixtureCount, 40),
    check("generated_probe_scope", evidence.generatedProbeCount, 1),
    check("dry_run", evidence.dryRunTotal, 41),
    check("apply", evidence.applyTotal, 41),
    check("idempotent_apply", evidence.idempotentApplyTotal, 0),
    check(
      "pack_identity",
      /^osborn-core-v1@1\.0\.0\+[0-9a-f]{8}$/.test(evidence.packIdentity),
      true,
    ),
    check("type_counts", normalizeCounts(evidence.typeCounts), OSBORN_SCHEMA_CANARY_TYPE_COUNTS),
    check("config_rollback", evidence.configDowngradedTo, "gbrain-base"),
    check("data_snapshot_rollback", evidence.dataSnapshotRestored, true),
    check(
      "protected_hashes",
      evidence.fixtureHashesUnchanged &&
        evidence.packSourceUnchanged &&
        evidence.productionConfigUnchanged,
      true,
    ),
  ];

  return {
    checks,
    schema_version: 1,
    status: checks.every(({ passed }) => passed) ? "PASS" : "FAIL",
  };
}

function check(id: string, actual: unknown, expected: unknown): GbrainSchemaCanaryCheck {
  return {
    actual,
    expected,
    id,
    passed: stableStringify(actual) === stableStringify(expected),
  };
}

function normalizeCounts(counts: SchemaTypeCounts): SchemaTypeCounts {
  return Object.fromEntries(
    OSBORN_CANONICAL_TYPES.map((type) => [type, counts[type]]),
  ) as unknown as SchemaTypeCounts;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
