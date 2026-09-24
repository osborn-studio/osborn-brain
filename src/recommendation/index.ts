export { canonicalJson, POLICY_VERSION, priority, recommend, sha256 } from "./core.ts";
export { manifest, runGoldenFixtures } from "./manifest.ts";
export { adaptPaMachineV1Quality, CONTENT_CONTEXT, deriveCStar } from "./quality.ts";
export { matchText, normalizeNFKC, normalizeText } from "./text.ts";
export type { Candidate, Quality, Question, RankedItem, RecommendationInput } from "./types.ts";
