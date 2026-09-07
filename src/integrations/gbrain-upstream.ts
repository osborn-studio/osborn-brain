import path from "node:path";

export const FROZEN_GBRAIN_COMMIT = "f72de97943eb9dc1292a80f85d19db7e311855dc";
export const FROZEN_GBRAIN_VERSION = "0.42.62.0";
export const FROZEN_GBRAIN_URL = "https://github.com/garrytan/gbrain.git";

export interface FrozenGbrainIdentity {
  readonly commit: string;
  readonly version: string;
  readonly status: string;
}

export interface ResolveFrozenGbrainUpstreamPathOptions {
  readonly projectRoot: string;
  readonly override?: string;
}

export function resolveFrozenGbrainUpstreamPath(
  options: ResolveFrozenGbrainUpstreamPathOptions,
): string {
  const projectRoot = validateAbsoluteNonRoot(options.projectRoot, "project root");
  if (options.override === undefined) return path.join(projectRoot, "vendor", "gbrain");

  const override = validateAbsoluteNonRoot(options.override, "gbrain upstream");
  if (isTemporaryPath(override)) {
    throw new Error("Frozen gbrain upstream must not use volatile temporary storage.");
  }
  return override;
}

export function validateFrozenGbrainIdentity(
  identity: FrozenGbrainIdentity,
): Pick<FrozenGbrainIdentity, "commit" | "version"> {
  const commit = identity.commit.trim();
  const version = identity.version.trim();
  if (commit !== FROZEN_GBRAIN_COMMIT) {
    throw new Error(
      `Frozen gbrain commit mismatch: expected ${FROZEN_GBRAIN_COMMIT}, received ${commit || "empty"}.`,
    );
  }
  if (version !== FROZEN_GBRAIN_VERSION) {
    throw new Error(
      `Frozen gbrain version mismatch: expected ${FROZEN_GBRAIN_VERSION}, received ${version || "empty"}.`,
    );
  }
  if (identity.status.trim() !== "") {
    throw new Error(
      "Frozen gbrain worktree is dirty; restore the pinned submodule before continuing.",
    );
  }
  return { commit, version };
}

function validateAbsoluteNonRoot(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path.`);
  }
  const normalized = path.normalize(value);
  if (path.parse(normalized).root === normalized) {
    throw new Error(`${label} must not be the filesystem root.`);
  }
  return normalized;
}

function isTemporaryPath(value: string): boolean {
  return ["/tmp", "/private/tmp"].some((temporaryRoot) => {
    const relative = path.relative(temporaryRoot, value);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}
