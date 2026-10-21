import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Per-user record encryption (spec 7.4): AES-256-GCM, a random nonce per record and
 * AAD = {table, row_id, user_id, key_version}. Erasing a user is destroying that user's keys:
 * nothing else about the append-only store has to change.
 */
export type SealErrorCode =
  | "seal_key_unavailable"
  | "seal_invalid"
  | "seal_context_mismatch"
  | "seal_user_erased";
export class SealError extends Error {
  constructor(readonly code: SealErrorCode) {
    super(code);
  }
}
export const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALG = "A256GCM";
const FILE_MAGIC = Buffer.from("OBSEAL01");
const NONCE = 12;
const TAG = 16;

export interface KeyProvider {
  /** An existing key; never creates one. Null when the version does not exist (erased or never made). */
  get(user: string, version: number): Buffer | null;
  /** The key new records are written with; may create the user's first key. Null if not allowed. */
  current(user: string): { version: number; key: Buffer } | null;
}
export interface Envelope {
  v: 1;
  alg: typeof ALG;
  user_id: string;
  key_version: number;
  nonce: string;
  ct: string;
}
export interface Context {
  table: string;
  row_id: string;
}
const aad = (context: Context, user: string, keyVersion: number) =>
  Buffer.from(
    JSON.stringify({
      table: context.table,
      row_id: context.row_id,
      user_id: user,
      key_version: keyVersion,
    }),
  );
function encrypt(key: Buffer, context: Context, user: string, version: number, plain: Buffer) {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(context, user, version));
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { nonce, body };
}
function decrypt(
  key: Buffer,
  context: Context,
  user: string,
  version: number,
  nonce: Buffer,
  body: Buffer,
) {
  if (nonce.length !== NONCE || body.length < TAG) throw new SealError("seal_invalid");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad(context, user, version));
    decipher.setAuthTag(body.subarray(body.length - TAG));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG)), decipher.final()]);
  } catch {
    // Wrong row, wrong table, wrong user, wrong key version or a modified byte all land here.
    throw new SealError("seal_invalid");
  }
}
/** Recognizes a sealed database value without needing a key. */
export function parseEnvelope(value: unknown): Envelope | null {
  if (typeof value !== "string" || !value.startsWith('{"v":1,"alg":"A256GCM"')) return null;
  try {
    const parsed = JSON.parse(value) as Envelope;
    if (
      parsed.v === 1 &&
      parsed.alg === ALG &&
      typeof parsed.user_id === "string" &&
      USER_ID.test(parsed.user_id) &&
      Number.isSafeInteger(parsed.key_version) &&
      parsed.key_version >= 1 &&
      typeof parsed.nonce === "string" &&
      typeof parsed.ct === "string" &&
      Object.keys(parsed).length === 6
    )
      return parsed;
  } catch {}
  return null;
}
export const isSealedValue = (value: unknown) => parseEnvelope(value) !== null;
export const isSealedFile = (bytes: Uint8Array) =>
  bytes.length > FILE_MAGIC.length + 2 &&
  Buffer.from(bytes.subarray(0, FILE_MAGIC.length)).equals(FILE_MAGIC);
/** `pa-machine:<user>:<item>:<revision>` is the only source key family the cloud host seals. */
export function userOfSourceKey(sourceKey: string): string | null {
  const match = /^pa-machine:([0-9a-f-]{36}):/.exec(sourceKey);
  return match?.[1] && USER_ID.test(match[1]) ? match[1] : null;
}

export class ContentSeal {
  constructor(readonly keys: KeyProvider) {}
  /** A sealed JSON envelope string (valid JSON, so JSON CHECK constraints keep passing). */
  seal(context: Context, user: string, plain: string | Uint8Array): string {
    if (!USER_ID.test(user)) throw new SealError("seal_invalid");
    const current = this.keys.current(user);
    if (!current) throw new SealError("seal_key_unavailable");
    const { nonce, body } = encrypt(
      current.key,
      context,
      user,
      current.version,
      Buffer.from(plain),
    );
    const envelope: Envelope = {
      v: 1,
      alg: ALG,
      user_id: user,
      key_version: current.version,
      nonce: nonce.toString("base64"),
      ct: body.toString("base64"),
    };
    return JSON.stringify(envelope);
  }
  open(context: Context, value: string): string {
    return this.openBytes(context, value).toString("utf8");
  }
  openBytes(context: Context, value: string): Buffer {
    const envelope = parseEnvelope(value);
    if (!envelope) throw new SealError("seal_invalid");
    const key = this.keys.get(envelope.user_id, envelope.key_version);
    if (!key) throw new SealError("seal_key_unavailable");
    return decrypt(
      key,
      context,
      envelope.user_id,
      envelope.key_version,
      Buffer.from(envelope.nonce, "base64"),
      Buffer.from(envelope.ct, "base64"),
    );
  }
  /** Binary file form: magic | header length | header JSON | nonce | ciphertext+tag. */
  sealFile(context: Context, user: string, plain: Uint8Array): Buffer {
    if (!USER_ID.test(user)) throw new SealError("seal_invalid");
    const current = this.keys.current(user);
    if (!current) throw new SealError("seal_key_unavailable");
    const { nonce, body } = encrypt(
      current.key,
      context,
      user,
      current.version,
      Buffer.from(plain),
    );
    const header = Buffer.from(
      JSON.stringify({
        v: 1,
        alg: ALG,
        user_id: user,
        key_version: current.version,
        table: context.table,
        row_id: context.row_id,
      }),
    );
    const length = Buffer.alloc(2);
    length.writeUInt16BE(header.length);
    return Buffer.concat([FILE_MAGIC, length, header, nonce, body]);
  }
  /** The expected context must equal the one in the header: a moved file is refused. */
  openFile(context: Context, bytes: Uint8Array): Buffer {
    const header = ContentSeal.fileHeader(bytes);
    if (!header || header.table !== context.table || header.row_id !== context.row_id)
      throw new SealError("seal_context_mismatch");
    const key = this.keys.get(header.user_id, header.key_version);
    if (!key) throw new SealError("seal_key_unavailable");
    const buf = Buffer.from(bytes);
    const start = FILE_MAGIC.length + 2 + buf.readUInt16BE(FILE_MAGIC.length);
    return decrypt(
      key,
      context,
      header.user_id,
      header.key_version,
      buf.subarray(start, start + NONCE),
      buf.subarray(start + NONCE),
    );
  }
  static fileHeader(
    bytes: Uint8Array,
  ): { user_id: string; key_version: number; table: string; row_id: string } | null {
    if (!isSealedFile(bytes)) return null;
    const buf = Buffer.from(bytes);
    const length = buf.readUInt16BE(FILE_MAGIC.length);
    const start = FILE_MAGIC.length + 2;
    if (buf.length < start + length + NONCE + TAG) return null;
    try {
      const header = JSON.parse(buf.subarray(start, start + length).toString("utf8"));
      if (
        header.v === 1 &&
        header.alg === ALG &&
        USER_ID.test(header.user_id) &&
        Number.isSafeInteger(header.key_version) &&
        header.key_version >= 1 &&
        typeof header.table === "string" &&
        typeof header.row_id === "string"
      )
        return header;
    } catch {}
    return null;
  }
  /** Header of a sealed value or file; undefined for plaintext. */
  static ownerOf(value: string | Uint8Array): { user_id: string; key_version: number } | undefined {
    if (typeof value === "string") {
      const envelope = parseEnvelope(value);
      return envelope
        ? { user_id: envelope.user_id, key_version: envelope.key_version }
        : undefined;
    }
    const header = ContentSeal.fileHeader(value);
    return header ? { user_id: header.user_id, key_version: header.key_version } : undefined;
  }
}

let active: ContentSeal | null = null;
/** The process-wide seal used by the store, snapshots and artifacts. Null = plaintext (tests, legacy). */
export function setActiveSeal(seal: ContentSeal | null) {
  active = seal;
}
export const activeSeal = () => active;
