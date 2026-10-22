import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import schema from "../../config/local-curation-artifact.schema.json" with { type: "json" };
import pins from "../../config/local-curator-package.json" with { type: "json" };
import { hashBytes, type SourceSnapshot, verifySnapshot } from "../capture/local-source.ts";
import { imaSourceKey, parseImaMarkdown } from "./ima-source.ts";

export const CURATOR_PACKAGE = Object.freeze(pins);
export const CURATOR_RESULT_SCHEMA = schema.definitions.curator;
const checkResult = new Ajv({ strict: true, allErrors: true }).compile<CuratorResult>(
  CURATOR_RESULT_SCHEMA,
);
const LIMIT = 2 * 1024 * 1024;
export interface CuratorSource {
  source_id: string;
  content_hash: string;
  filename: string;
}
export interface CuratorPacket extends CuratorSource {
  content: string;
}
export interface CuratorResult {
  schema_version: 1;
  skill_version: string;
  source: CuratorSource;
  provider: string;
  model: string;
  kind: "article" | "personal_note" | "project" | "transcript" | "research" | "other";
  summary: string;
  relevance: string;
  claims: {
    claim: string;
    quote: string;
    epistemic_type: "source_claim" | "interpretation" | "implication";
  }[];
  topics: string[];
  projects: string[];
  entities: string[];
  concept_candidates: string[];
  next_actions: string[];
  related_notes: string[];
  review_queue: string[];
}
export interface QuoteLocation {
  character_start: number;
  character_end: number;
  byte_start: number;
  byte_end: number;
  line_start: number;
  line_end: number;
}
export interface QuoteMapping {
  claim_index: number;
  version_id: string;
  quote_hash: string;
  quote_status: "located" | "ambiguous" | "missing";
  locations: QuoteLocation[];
}
export type Coverage = number | "unknown";
export interface CuratorProcess {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
export interface CuratorSpawnSpec {
  argv: string[];
  cwd: string;
  shell: false;
}
export type SpawnCurator = (spec: CuratorSpawnSpec) => CuratorProcess;
export interface CuratorOptions {
  pythonPath: string;
  packageRoot: string;
  releaseManifest: string;
  workRoot: string;
  artifactRoot: string;
  snapshotRoot: string;
  sourceRoots: readonly string[];
  spawn?: SpawnCurator;
  timeoutMs?: number;
}
export function stableJson(value: unknown): string {
  function sort(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, sort(x)]),
      );
    return v;
  }
  return `${JSON.stringify(sort(value))}\n`;
}
export function validateCuratorResult(value: unknown): CuratorResult {
  if (!checkResult(value)) throw new Error("invalid_schema");
  return value;
}
export function checkCoverage(value: Coverage): void {
  if (
    value !== "unknown" &&
    (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
  )
    throw new Error("invalid_schema");
}
/** Project model evidence without changing the frozen source bytes or their identity. */
export function sourceEvidence(bytes: Uint8Array, sourceKey?: string) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!sourceKey?.startsWith("ima:"))
    return {
      text,
      title: text.match(/^\uFEFF?#\s+([^\r\n]*)/)?.[1] ?? "",
      start: 0,
      end: text.length,
      ima: false,
    };
  try {
    const parsed = parseImaMarkdown(bytes);
    if (imaSourceKey(parsed) !== sourceKey || parsed.bodyState !== "available") throw new Error();
    const start = text.indexOf("\n---\n", 4) + 5;
    const end = start + parsed.bodyText.length;
    if (start < 5 || text.slice(start, end) !== parsed.bodyText) throw new Error();
    return { text: parsed.bodyText, title: parsed.title, start, end, ima: true };
  } catch {
    throw new Error("invalid_source");
  }
}

/** No normalization: offsets always address the full frozen bytes; IMA search excludes frontmatter. */
export function locateQuotes(
  bytes: Uint8Array,
  quotes: readonly string[],
  versionId: string,
  sourceKey?: string,
): QuoteMapping[] {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (bytes.byteLength > LIMIT) throw new Error("input_too_large");
  const evidence = sourceEvidence(bytes, sourceKey);
  const characters = new Uint32Array(text.length + 1);
  const byteOffsets = new Uint32Array(text.length + 1);
  const lines = new Uint32Array(text.length + 1);
  let character = 0;
  let byteOffset = 0;
  let line = 1;
  let cursor = 0;
  for (const point of text) {
    for (let unit = 0; unit < point.length; unit++) {
      characters[cursor + unit] = character;
      byteOffsets[cursor + unit] = byteOffset;
      lines[cursor + unit] = line;
    }
    cursor += point.length;
    character++;
    byteOffset += Buffer.byteLength(point);
    if (point === "\n") line++;
  }
  characters[cursor] = character;
  byteOffsets[cursor] = byteOffset;
  lines[cursor] = line;
  let totalLocations = 0;
  return quotes.map((quote, claim_index) => {
    if (typeof quote !== "string" || !quote.trim() || Buffer.from(quote).toString("utf8") !== quote)
      throw new Error("invalid_schema");
    const locations: QuoteLocation[] = [];
    for (
      let start = text.indexOf(quote, evidence.start);
      start !== -1 && start + quote.length <= evidence.end;
      start = text.indexOf(quote, start + 1)
    ) {
      if (++totalLocations > 100_000) throw new Error("output_limit");
      const end = start + quote.length;
      locations.push({
        character_start: characters[start] ?? 0,
        character_end: characters[end] ?? 0,
        byte_start: byteOffsets[start] ?? 0,
        byte_end: byteOffsets[end] ?? 0,
        line_start: lines[start] ?? 1,
        line_end: lines[end - 1] ?? 1,
      });
    }
    return {
      claim_index,
      version_id: versionId,
      quote_hash: hashBytes(quote),
      quote_status:
        locations.length === 0 ? "missing" : locations.length === 1 ? "located" : "ambiguous",
      locations,
    };
  });
}
export function overlaps(a: string, b: string): boolean {
  const inside = (x: string, y: string) => {
    const r = path.relative(x, y);
    return r === "" || (r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
  };
  return inside(a, b) || inside(b, a);
}
/** Check every component, not merely realpath equality of the last component. */
export function safePath(file: string): void {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || file.includes("\0"))
    throw new Error("unsafe_path");
  let current = path.parse(file).root;
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error("unsafe_symlink");
  }
  const resolved = realpathSync(file);
  if (resolved === file) return;
  // Bun on macOS can return a sibling hard-link name during create-only
  // publication. Accept only that same-directory inode, never a path alias.
  const parent = path.dirname(file);
  const named = lstatSync(file);
  if (
    !named.isFile() ||
    named.nlink < 2 ||
    path.dirname(resolved) !== parent ||
    realpathSync(parent) !== parent
  )
    throw new Error("unsafe_path");
  const entries = readdirSync(parent);
  if (!entries.includes(path.basename(file)) || !entries.includes(path.basename(resolved)))
    throw new Error("unsafe_path");
  const other = lstatSync(resolved);
  if (
    !other.isFile() ||
    other.isSymbolicLink() ||
    other.dev !== named.dev ||
    other.ino !== named.ino
  )
    throw new Error("unsafe_path");
}
export function privateRoot(root: string): void {
  safePath(root);
  const s = lstatSync(root);
  if (!s.isDirectory() || (s.mode & 0o077) !== 0 || s.uid !== process.getuid?.())
    throw new Error("unsafe_private_root");
}
export function readSafe(file: string, limit = LIMIT): Buffer {
  safePath(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw new Error("unsafe_file");
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    const named = lstatSync(file);
    if (
      bytes.length > limit ||
      before.ino !== named.ino ||
      before.dev !== named.dev ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error("source_changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}
export function syncDirectory(root: string): void {
  safePath(root);
  const fd = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function createOnly(file: string, bytes: Uint8Array, mode = 0o600): "created" | "existing" {
  const parent = path.dirname(file);
  safePath(parent);
  const temporary = path.join(parent, `.pending-${crypto.randomUUID()}`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(temporary, file);
      syncDirectory(parent);
      return "created";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!readSafe(file, Math.max(bytes.length, LIMIT)).equals(Buffer.from(bytes)))
        throw new Error("output_conflict");
      return "existing";
    }
  } finally {
    unlinkSync(temporary);
  }
}
function listFiles(root: string): string[] {
  safePath(root);
  return readdirSync(root)
    .sort()
    .flatMap((name) => {
      const file = path.join(root, name);
      safePath(file);
      return lstatSync(file).isDirectory() ? listFiles(file).map((x) => `${name}/${x}`) : [name];
    });
}
function packageBytes(options: CuratorOptions): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>();
  try {
    const releaseBytes = readSafe(options.releaseManifest);
    if (hashBytes(releaseBytes) !== pins.release_manifest_sha256) throw new Error();
    const release = JSON.parse(releaseBytes.toString("utf8"));
    if (
      release.release_id !== pins.release_id ||
      release.digest !== pins.release_digest ||
      release.source_commit !== pins.source_commit ||
      release.asset.id !== pins.skill_id ||
      release.asset.version !== pins.version
    )
      throw new Error();
    if (
      stableJson(listFiles(options.packageRoot).sort()) !==
      stableJson(Object.keys(pins.files).sort())
    )
      throw new Error();
    for (const [name, expected] of Object.entries(pins.files)) {
      const file = path.join(options.packageRoot, name);
      const content = readSafe(file);
      if (hashBytes(content) !== expected || (lstatSync(file).mode & 0o022) !== 0)
        throw new Error();
      bytes.set(name, content);
    }
    const skill = JSON.parse(bytes.get("skill.json")?.toString("utf8") ?? "null");
    if (
      skill.id !== pins.skill_id ||
      skill.version !== pins.version ||
      hashBytes(bytes.get("scripts/curator.py") ?? "") !== pins.curator_sha256
    )
      throw new Error();
  } catch {
    throw new Error("package_drift");
  }
  return bytes;
}
export const spawnCurator: SpawnCurator = ({ argv, cwd }) => {
  const binary = argv[0];
  if (!binary) throw new Error("dependency_unavailable");
  const child = spawn(binary, argv.slice(1), {
    cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", () => reject(new Error("dependency_unavailable")));
    child.once("close", (code) => resolve(code ?? -1));
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill() {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
};
export class CuratorRuntime {
  readonly #options: CuratorOptions;
  readonly #spawn: SpawnCurator;
  readonly #timeout: number;
  readonly #helper: string;
  #busy = false;
  #unreaped = 0;
  constructor(options: CuratorOptions) {
    this.#options = { ...options, sourceRoots: [...options.sourceRoots] };
    this.#spawn = options.spawn ?? spawnCurator;
    this.#timeout = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 30_000)
      throw new Error("invalid_timeout");
    this.#paths();
    this.#helper = path.join(options.workRoot, `curator-${pins.curator_sha256}.py`);
  }
  #paths() {
    const o = this.#options;
    for (const root of [o.workRoot, o.artifactRoot, o.snapshotRoot]) privateRoot(root);
    safePath(o.pythonPath);
    if (!lstatSync(o.pythonPath).isFile() || !(lstatSync(o.pythonPath).mode & 0o111))
      throw new Error("dependency_unavailable");
    for (const root of o.sourceRoots) {
      safePath(root);
      if (!lstatSync(root).isDirectory()) throw new Error("unsafe_source_root");
    }
    const protectedRoots = [
      ...o.sourceRoots,
      o.snapshotRoot,
      o.packageRoot,
      path.dirname(o.releaseManifest),
    ];
    if (
      overlaps(o.workRoot, o.artifactRoot) ||
      [o.workRoot, o.artifactRoot].some((root) =>
        protectedRoots.some((source) => overlaps(root, source)),
      )
    )
      throw new Error("source_runtime_overlap");
  }
  #verifyPackage() {
    this.#paths();
    const files = packageBytes(this.#options);
    // Execute a frozen single-file copy in isolated Python mode. No import path points at article or mutable package directories.
    createOnly(this.#helper, files.get("scripts/curator.py") ?? Buffer.alloc(0), 0o400);
    if (
      (lstatSync(this.#helper).mode & 0o222) !== 0 ||
      hashBytes(readSafe(this.#helper)) !== pins.curator_sha256
    )
      throw new Error("package_drift");
  }
  #snapshot(snapshot: SourceSnapshot): Buffer {
    safePath(snapshot.raw_path);
    safePath(path.join(path.dirname(snapshot.raw_path), "manifest.json"));
    const bytes = verifySnapshot(this.#options.snapshotRoot, snapshot);
    if (snapshot.utf8 !== "valid" || bytes.length > LIMIT) throw new Error("invalid_source");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.trim()) throw new Error("invalid_source");
    return bytes;
  }
  async #run(argv: string[]): Promise<string> {
    this.#verifyPackage();
    const process = this.#spawn({
      argv: [this.#options.pythonPath, "-I", "-B", ...argv],
      cwd: this.#options.workRoot,
      shell: false,
    });
    this.#unreaped++;
    void process.exited.then(
      () => {
        this.#unreaped--;
      },
      () => {
        this.#unreaped--;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (stream: AsyncIterable<Uint8Array>, limit: number) => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.byteLength;
        if (total > limit) throw new Error("output_limit");
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };
    try {
      const [stdout, stderr, code] = await Promise.race([
        Promise.all([read(process.stdout, LIMIT), read(process.stderr, 64 * 1024), process.exited]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), this.#timeout);
        }),
      ]);
      this.#verifyPackage();
      if (code === 2) throw new Error("output_conflict");
      if (code !== 0) throw new Error("curator_failed");
      if (stderr.length) throw new Error("invalid_status");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
    } catch (error) {
      process.kill();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  async #python() {
    if (
      !/^Python (?:3\.(?:9|[1-9][0-9]+)|[4-9]\.\d+)\.\d+\r?\n?$/.test(
        await this.#run(["--version"]),
      )
    )
      throw new Error("dependency_unavailable");
  }
  /**
   * Removes every intermediate the helper process needed: the article Markdown, validated result
   * files and the sidecar tree. The frozen helper script itself stays. Called after each task so
   * article text and curated results never outlive their use (spec 7.4); also at startup.
   */
  purgeWork(): number {
    if (this.#busy || this.#unreaped > 0) throw new Error("output_conflict");
    const root = this.#options.workRoot;
    let removed = 0;
    for (const name of readdirSync(root)) {
      if (name === path.basename(this.#helper)) continue;
      rmSync(path.join(root, name), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }
  /** Waits for a killed helper to be reaped, then purges; throws if it still cannot (never a silent skip). */
  async purgeWorkWhenIdle(timeoutMs = 15_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        return this.purgeWork();
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  async #exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.#busy || this.#unreaped > 0) throw new Error("output_conflict");
    this.#busy = true;
    try {
      return await action();
    } finally {
      this.#busy = false;
    }
  }
  async #prepare(snapshot: SourceSnapshot) {
    this.#verifyPackage();
    const bytes = this.#snapshot(snapshot);
    const evidence = sourceEvidence(bytes, snapshot.source_key);
    await this.#python();
    const markdownPath = path.join(this.#options.workRoot, `${snapshot.raw_sha256}.md`);
    createOnly(markdownPath, bytes);
    const packet = this.#json(await this.#run([this.#helper, "prepare", "--source", markdownPath]));
    const expected: CuratorPacket = {
      source_id: hashBytes(markdownPath),
      content_hash: snapshot.raw_sha256,
      filename: path.basename(markdownPath),
      content: bytes.toString("utf8"),
    };
    this.#unchanged(snapshot, markdownPath, bytes);
    if (stableJson(packet) !== stableJson(expected)) throw new Error("invalid_packet");
    return { packet: { ...expected, content: evidence.text }, markdownPath };
  }
  #json(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("invalid_json");
    }
  }
  #unchanged(snapshot: SourceSnapshot, markdown: string, bytes: Buffer) {
    if (!this.#snapshot(snapshot).equals(bytes) || !readSafe(markdown).equals(bytes))
      throw new Error("source_changed");
  }
  prepare(snapshot: SourceSnapshot) {
    return this.#exclusive(() => this.#prepare(snapshot));
  }
  async #validate(snapshot: SourceSnapshot, value: unknown, coverage: Coverage) {
    checkCoverage(coverage);
    const result = validateCuratorResult(JSON.parse(stableJson(value)));
    const prepared = await this.#prepare(snapshot);
    const { content, ...source } = prepared.packet;
    const bytes = this.#snapshot(snapshot);
    if (stableJson(result.source) !== stableJson(source)) throw new Error("source_changed");
    const mappings = locateQuotes(
      bytes,
      result.claims.map((claim) => claim.quote),
      snapshot.raw_sha256,
      snapshot.source_key,
    );
    if (mappings.some((mapping) => mapping.quote_status === "missing"))
      throw new Error("evidence_mismatch");
    const resultPath = path.join(
      this.#options.workRoot,
      `${hashBytes(stableJson(result))}.result.json`,
    );
    createOnly(resultPath, Buffer.from(stableJson(result)));
    const receipt = this.#json(
      await this.#run([
        this.#helper,
        "validate",
        "--source",
        prepared.markdownPath,
        "--result",
        resultPath,
      ]),
    );
    this.#unchanged(snapshot, prepared.markdownPath, bytes);
    if (!readSafe(resultPath).equals(Buffer.from(stableJson(result))))
      throw new Error("source_changed");
    if (stableJson(receipt) !== stableJson({ status: "valid", semantic_entailment_checked: false }))
      throw new Error("invalid_status");
    return {
      ...prepared,
      result,
      resultPath,
      quote_mappings: mappings,
      source_completeness: snapshot.source_completeness,
      processing_coverage: coverage,
      semantic_support: "unchecked" as const,
    };
  }
  validate(snapshot: SourceSnapshot, result: unknown, coverage: Coverage = "unknown") {
    return this.#exclusive(() => this.#validate(snapshot, result, coverage));
  }
  commit(snapshot: SourceSnapshot, result: unknown, coverage: Coverage = "unknown") {
    return this.#exclusive(async () => {
      const validated = await this.#validate(snapshot, result, coverage);
      const output = path.join(this.#options.workRoot, "curator-sidecars");
      try {
        mkdirSync(output, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      privateRoot(output);
      for (const name of readdirSync(output)) safePath(path.join(output, name));
      const expected = path.join(
        output,
        `${validated.packet.source_id}-${snapshot.raw_sha256}-${pins.version}.curated.json`,
      );
      const receipt = this.#json(
        await this.#run([
          this.#helper,
          "commit",
          "--source",
          validated.markdownPath,
          "--result",
          validated.resultPath,
          "--output",
          output,
        ]),
      );
      this.#unchanged(snapshot, validated.markdownPath, this.#snapshot(snapshot));
      const status = (receipt as { status?: unknown })?.status;
      if (
        (status !== "created" && status !== "existing") ||
        stableJson(receipt) !== stableJson({ status, artifact: expected })
      )
        throw new Error("invalid_status");
      if (
        stableJson(this.#json(readSafe(expected).toString("utf8"))) !==
          stableJson(validated.result) ||
        !readSafe(validated.resultPath).equals(Buffer.from(stableJson(validated.result)))
      )
        throw new Error("output_conflict");
      syncDirectory(output);
      return { ...validated, status, artifact: expected };
    });
  }
}
