import Ajv from "ajv";

import manifestSchema from "../../config/version-manifest.schema.json" with { type: "json" };

export interface VersionManifest {
  $schema?: string;
  manifestVersion: 1;
  project: {
    commit: string;
    version: string;
  };
  gbrain: {
    commit: string;
    dirty: boolean;
    source: "local-fork" | "official-upstream";
    version: string;
  };
  schemaPack: {
    hash: string;
    name: string;
  };
  storage: {
    engine: "unresolved" | "pglite" | "postgres";
    imageDigest: string;
  };
  runtime: {
    bunVersion: string;
  };
  models: {
    embedding: {
      dimension: number | null;
      id: string;
    };
    reranker: {
      id: string;
    };
  };
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validate = ajv.compile<VersionManifest>(manifestSchema);
const secretKeyPattern = /(key|password|secret|token|url)/i;

export function validateVersionManifest(value: unknown): VersionManifest {
  if (!validate(value)) {
    const detail = ajv.errorsText(validate.errors, { separator: "; " });
    throw new Error(`Invalid version manifest: ${detail}`);
  }

  return value;
}

export function redactVersionManifest(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactVersionManifest);
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        secretKeyPattern.test(key) ? "<redacted>" : redactVersionManifest(nestedValue),
      ]),
    );
  }

  return value;
}

export async function loadVersionManifest(path: string): Promise<VersionManifest> {
  return validateVersionManifest(await Bun.file(path).json());
}
