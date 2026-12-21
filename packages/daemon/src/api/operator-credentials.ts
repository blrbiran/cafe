import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "@cafe/protocol/peer";

const HEX_256 = /^[0-9a-f]{64}$/;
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
  #digest: string;

  constructor(home: string, verifier: OperatorVerifier, log?: Log, generateKey = newKey) {
    this.#file = join(home, "operator.key");
    this.#verifier = verifier;
    this.#generateKey = generateKey;
    this.#digest = this.load(log).digest;
  }

  get digest(): string { return this.#digest; }

  verify(candidate: string | undefined): boolean {
    if (!candidate || !HEX_256.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(operatorDigest(candidate), "hex"), Buffer.from(this.digest, "hex"));
  }

  private load(log?: Log): { key: string; digest: string } {
    const file = this.#file;
    const priorDigest = this.#verifier.read();
    if (!existsSync(file)) {
      if (priorDigest) throw new Error(`operator key is missing from ${file}; restore it from backup before starting Cafe, or run \`cafe operator reset --yes\` to abandon this Host's operator authority`);
      const key = this.#generateKey();
      if (!HEX_256.test(key)) throw new Error("generated operator key is not 64 hex characters");
      try {
        writeFileSync(file, key, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const key = readFileSync(file, "utf8");
    if (!HEX_256.test(key)) throw new Error(`invalid Cafe operator key at ${file}; restore it from backup or run \`cafe operator reset --yes\``);
    // #216: startup repairs loose permissions in place.
    if ((statSync(file).mode & 0o077) !== 0) {
      chmodSync(file, 0o600);
      log?.(`tightened ${file} permissions to 0600`);
    }
    const digest = operatorDigest(key);
    if (priorDigest && priorDigest !== digest) throw new Error(`Cafe operator key does not match its stored digest; restore it from backup or run \`cafe operator reset --yes\` to abandon this Host's operator authority`);
    if (!priorDigest) this.#verifier.commit(digest);
    return { key, digest };
  }

  rotate(opts: { currentKey?: string; reset?: boolean }, log?: Log): void {
    let priorDigest: string | undefined;
    try {
      priorDigest = this.load(log).digest;
    } catch (error) {
      if (!opts.reset) throw error;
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
