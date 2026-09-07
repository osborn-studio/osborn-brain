import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";

import todayRuntimeInputSchema from "../../config/today-runtime-input.schema.json" with {
  type: "json",
};
import { generateTodayBrief, type TodayBriefInput } from "./today-brief.ts";

export interface TodayRuntimeInputFile extends Omit<TodayBriefInput, "now"> {
  readonly schema_version: "osborn-today-runtime-input-v1";
}

export type TodayRuntimeInputErrorCode =
  | "input_read_failed"
  | "invalid_input"
  | "invalid_input_path"
  | "unsafe_input";

export class TodayRuntimeInputError extends Error {
  constructor(
    readonly code: TodayRuntimeInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TodayRuntimeInputError";
  }
}

const maximumInputBytes = 5 * 1024 * 1024;
const validateInputFile = new Ajv({ allErrors: true, strict: true }).compile<TodayRuntimeInputFile>(
  todayRuntimeInputSchema,
);

export async function loadTodayRuntimeInput(
  filePath: string,
  now: string,
): Promise<TodayBriefInput | null> {
  const normalizedPath = validateInputPath(filePath);
  let metadata: Stats;
  try {
    metadata = await lstat(normalizedPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new TodayRuntimeInputError("input_read_failed", "Today input metadata is unreadable.");
  }
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new TodayRuntimeInputError("unsafe_input", "Today input must be a regular file.");
  }
  if (metadata.size < 2 || metadata.size > maximumInputBytes) {
    throw new TodayRuntimeInputError("invalid_input", "Today input size is invalid.");
  }

  let raw: string;
  try {
    const handle = await open(normalizedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const openedMetadata = await handle.stat();
      if (
        !openedMetadata.isFile() ||
        openedMetadata.size !== metadata.size ||
        openedMetadata.dev !== metadata.dev ||
        openedMetadata.ino !== metadata.ino
      ) {
        throw new TodayRuntimeInputError(
          "unsafe_input",
          "Today input changed while it was being opened.",
        );
      }
      raw = await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof TodayRuntimeInputError) throw error;
    if (errorCode(error) === "ELOOP") {
      throw new TodayRuntimeInputError("unsafe_input", "Today input must not be a symlink.");
    }
    throw new TodayRuntimeInputError("input_read_failed", "Today input could not be read.");
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TodayRuntimeInputError("invalid_input", "Today input is not valid JSON.");
  }
  if (!validateInputFile(value)) {
    throw new TodayRuntimeInputError(
      "invalid_input",
      "Today input does not match the runtime input contract.",
    );
  }
  const { schema_version: _schemaVersion, ...snapshot } = value;
  const input: TodayBriefInput = { ...snapshot, now };
  try {
    generateTodayBrief(input);
  } catch {
    throw new TodayRuntimeInputError(
      "invalid_input",
      "Today input failed deterministic brief validation.",
    );
  }
  return input;
}

function validateInputPath(value: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.parse(value).root === value) {
    throw new TodayRuntimeInputError(
      "invalid_input_path",
      "Today input path must be absolute and non-root.",
    );
  }
  return path.normalize(value);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}
