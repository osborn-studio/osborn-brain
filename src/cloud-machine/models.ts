// The reviewed allow-list of cloud analysis models (knowledge loop item 10). The runtime schema
// and the Python ops modules (configure_machine.py, deepseek-egress.py) must list the same models;
// tests/cloud-machine/models.test.ts enforces that. Switching the active model is an operator step:
// a budget migration to a budget for the new model (ops/cloud/configure_machine.py --switch-model).
export const BRAIN_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;
export type BrainModel = (typeof BRAIN_MODELS)[number];
export const isBrainModel = (value: unknown): value is BrainModel =>
  typeof value === "string" && (BRAIN_MODELS as readonly string[]).includes(value);
