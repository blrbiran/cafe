import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "@cafe/protocol/peer";
import { KEY_HEX, KeyFileError, readKeyFile } from "../key-file.ts";

/** What a person does about an operator key that is lost or damaged. */
export const OPERATOR_KEY_NEXT = "restore operator.key from a backup, or run cafe operator rotate --reset --yes to make a new one";
const newKey = () => randomBytes(32).toString("hex");

type OperatorVerifier = { read: () => string | undefined; commit: (digest: string) => undefined };
type Log = (message: string) => void;
const operatorDigest = (key: string) => createHash("sha256").update(key).digest("hex");

/**
 * This Home's local operator key (`operator.key`) and the digest the store keeps to verify it. Round 172:
 * moved out of the retired update-maintenance protocol, whose request proofs it also used to derive.
 */
export class OperatorCredentials {
  readonly #file: string;
  readonly #verifier: OperatorVerifier;
  readonly #generateKey: () => string;
  #digest: string | undefined;

  constructor(home: string, verifier: OperatorVerifier, log?: Log, generateKey = newKey) {
    this.#file = join(home, "operator.key");
    this.#verifier = verifier;
    this.#generateKey = generateKey;
    try {
      this.#digest = this.load(log);
    } catch (error) {
      if (!(error instanceof KeyFileError)) throw error;
      // A lost key must not keep the daemon down: only a running daemon can reset it. Until the person
      // restores or resets it, no other key verifies.
      this.#digest = verifier.read();
      log?.(`operator actions are unavailable: ${error.message}\nnext: ${OPERATOR_KEY_NEXT}`);
    }
  }

  get digest(): string | undefined { return this.#digest; }

  verify(candidate: string | undefined): boolean {
    if (!candidate || !this.#digest || !KEY_HEX.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(operatorDigest(candidate), "hex"), Buffer.from(this.#digest, "hex"));
  }

  /** The digest of the key on disk; creates the key of a new Home. */
  private load(log?: Log): string {
    const file = this.#file;
    const priorDigest = this.#verifier.read();
    if (!priorDigest) {
      const key = this.#generateKey();
      if (!KEY_HEX.test(key)) throw new Error("generated operator key is not 64 hex characters");
      try {
        writeFileSync(file, key, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const digest = operatorDigest(readKeyFile(file, log));
    if (priorDigest && priorDigest !== digest) throw new KeyFileError("invalid", `${file} does not match this Host's stored digest`);
    if (!priorDigest) this.#verifier.commit(digest);
    return digest;
  }

  rotate(opts: { currentKey?: string; reset?: boolean }, log?: Log): void {
    let priorDigest: string | undefined;
    try {
      priorDigest = this.load(log);
    } catch (error) {
      if (!opts.reset) throw error instanceof KeyFileError ? new RpcError(`operator_key_${error.reason}`, `${error.message}\nnext: ${OPERATOR_KEY_NEXT}`) : error;
      log?.(`resetting the operator key: ${(error as Error).message}`);
    }
    if (!opts.reset && (!priorDigest || !timingSafeEqual(Buffer.from(operatorDigest(opts.currentKey ?? ""), "hex"), Buffer.from(priorDigest, "hex")))) {
      throw new RpcError("unauthorized", "operator key rotation requires the current local operator credential");
    }
    const key = this.#generateKey();
    const digest = operatorDigest(key);
    const stage = `${this.#file}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync(stage, "wx", 0o600);
    try {
      try { writeFileSync(fd, key); } finally { closeSync(fd); }
      renameSync(stage, this.#file);
    } catch (error) {
      try { unlinkSync(stage); } catch { /* the staged copy may already be gone */ }
      throw error;
    }
    // The two durable writes can split: the old digest keeps verifying until the verifier commit succeeds.
    this.#verifier.commit(digest);
    this.#digest = digest;
    log?.(`rotated ${this.#file}`);
  }
}
