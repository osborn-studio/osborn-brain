import type { RecommendationInput } from "./types.ts";

declare const validate: (value: unknown) => value is RecommendationInput;
export = validate;
