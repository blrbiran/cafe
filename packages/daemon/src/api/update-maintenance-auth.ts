import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_DRAIN_MS } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { z } from "zod";

export const newMaintenanceNonce = () => randomBytes(32).toString("hex");

const HEX_256 = /^[0-9a-f]{64}$/;
const hex256 = z.string().regex(HEX_256);
const count = z.number().int().nonnegative().safe();
const timeoutMs = count.max(MAX_DRAIN_MS);
const witness = z.object({
  homeId: z.string().regex(/^[0-9a-f]{16}$/),
  pid: count.min(1),
  incarnation: hex256,
  version: z.string().min(1).max(128),
}).strict();
export type MaintenanceWitness = z.infer<typeof witness>;

const attempt = z.object({ attemptId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), offer: hex256 }).strict();
const granted = attempt.extend({ grant: hex256 });
const received = granted.extend({ receipt: hex256 });
const base = z.object({ version: z.literal(2), nonce: hex256 }).strict();
const requestBase = base.extend({ direction: z.literal("request") });
const instanceRequest = requestBase.extend({
  method: z.literal("GET"), operation: z.literal("instance"), witness: z.null(), payload: z.object({}).strict(),
});
const mutationBase = requestBase.extend({ method: z.literal("POST"), witness });
const mutationRequest = z.discriminatedUnion("operation", [
  mutationBase.extend({ operation: z.literal("prepare"), payload: attempt.extend({ timeoutMs }) }),
  mutationBase.extend({ operation: z.literal("drain"), payload: granted }),
  mutationBase.extend({ operation: z.literal("stop"), payload: received }),
]);
const requestSchema = z.discriminatedUnion("operation", [instanceRequest, ...mutationRequest.options]);

const responseBase = base.extend({ direction: z.literal("response"), witness, requestDigest: hex256 });
const mutationResponse = responseBase.extend({ method: z.literal("POST") });
const responseSchema = z.discriminatedUnion("operation", [
  responseBase.extend({ method: z.literal("GET"), operation: z.literal("instance"), payload: z.object({ offer: hex256 }).strict() }),
  mutationResponse.extend({
    operation: z.literal("prepare"), payload: granted.extend({ timeoutMs, beginWithinMs: count, expiresInMs: count }),
  }),
  mutationResponse.extend({
    operation: z.literal("drain"), payload: received.extend({ waitedMs: count, openThreads: count, retryable: z.array(z.string().min(1)) }),
  }),
  mutationResponse.extend({ operation: z.literal("stop"), payload: received.extend({ ok: z.literal(true) }) }),
]);
const signedRequest = z.object({ envelope: mutationRequest, proof: hex256 }).strict();
const signedResponse = z.object({ envelope: responseSchema, proof: hex256 }).strict();

export type MaintenanceInstanceRequest = z.infer<typeof instanceRequest>;
export type MaintenanceMutation = z.infer<typeof mutationRequest>;
export type MaintenanceRequest = z.infer<typeof requestSchema>;
export type MaintenanceResponse = z.infer<typeof responseSchema>;
type WithoutRequestDigest<T> = T extends MaintenanceResponse ? Omit<T, "requestDigest"> : never;
export type MaintenanceSuccess = WithoutRequestDigest<MaintenanceResponse>;

export function parseMaintenanceInstanceRequest(value: unknown): MaintenanceInstanceRequest | undefined {
  const parsed = instanceRequest.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Decode a bounded wire frame without JSON.parse's ambiguous last-key-wins semantics. */
export function decodeMaintenanceJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // JSON.parse checked the grammar. Scan valid tokens only to track keys within their object.
  const scopes: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case "{": scopes.push(new Set()); break;
      case "}": scopes.pop(); break;
      case '"': {
        const start = i++;
        while (text[i] !== '"') {
          if (text[i] === "\\") i++; // Skip the escaped character, including an escaped quote.
          i++;
        }
        let next = i + 1;
        while (/[ \t\r\n]/.test(text[next] ?? "")) next++;
        if (text[next] === ":") {
          const key = JSON.parse(text.slice(start, i + 1)) as string;
          const keys = scopes.at(-1)!;
          if (keys.has(key)) throw new SyntaxError("duplicate maintenance JSON field");
          keys.add(key);
        }
        break;
      }
    }
  }
  return value;
}

// Encode validated JSON with lexicographically ordered ASCII field names and ordered arrays.
function canonical(value: MaintenanceRequest | MaintenanceResponse): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (field === null || typeof field !== "object" || Array.isArray(field)) return field;
    const record = field as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

function sameWitness(a: MaintenanceWitness, b: MaintenanceWitness): boolean {
  return a.homeId === b.homeId && a.pid === b.pid && a.incarnation === b.incarnation && a.version === b.version;
}

function responseMatches(request: MaintenanceRequest, response: MaintenanceResponse): boolean {
  if (request.nonce !== response.nonce || request.operation !== response.operation) return false;
  if (request.operation === "instance") return true;
  if (response.operation === "instance" || !sameWitness(request.witness, response.witness)) return false;
  if (request.payload.attemptId !== response.payload.attemptId || request.payload.offer !== response.payload.offer) return false;
  if (request.operation === "prepare") return response.operation === "prepare" && request.payload.timeoutMs === response.payload.timeoutMs;
  if (request.payload.grant !== response.payload.grant) return false;
  return request.operation !== "stop" || (response.operation === "stop" && request.payload.receipt === response.payload.receipt);
}

const requestDigest = (request: MaintenanceRequest) => createHash("sha256").update(canonical(request)).digest("hex");
const mac = (key: Buffer, envelope: MaintenanceRequest | MaintenanceResponse) => createHmac("sha256", key).update(canonical(envelope)).digest();

/** One credential image. Daemon callers bind offers and attempts to the current object's identity. */
export class MaintenanceProofs {
  readonly #requestKey: Buffer;
  readonly #responseKey: Buffer;

  constructor(operatorKey: string) {
    const secret = Buffer.from(hex256.parse(operatorKey), "hex");
    try {
      this.#requestKey = createHmac("sha256", secret).update("cafe/maintenance/v2/request").digest();
      this.#responseKey = createHmac("sha256", secret).update("cafe/maintenance/v2/response").digest();
    } finally {
      secret.fill(0);
    }
  }

  signRequest(request: MaintenanceMutation): z.infer<typeof signedRequest> {
    const envelope = mutationRequest.parse(request);
    return { envelope, proof: mac(this.#requestKey, envelope).toString("hex") };
  }

  verifyRequest(value: unknown, operation: MaintenanceMutation["operation"], expectedWitness: MaintenanceWitness): MaintenanceMutation | undefined {
    const parsed = signedRequest.safeParse(value);
    if (!parsed.success) return undefined;
    const { envelope, proof } = parsed.data;
    if (envelope.operation !== operation || !sameWitness(envelope.witness, expectedWitness)) return undefined;
    return timingSafeEqual(mac(this.#requestKey, envelope), Buffer.from(proof, "hex")) ? envelope : undefined;
  }

  signResponse(request: MaintenanceRequest, response: MaintenanceSuccess): z.infer<typeof signedResponse> {
    const accepted = requestSchema.parse(request);
    const envelope = responseSchema.parse({ ...response, requestDigest: requestDigest(accepted) });
    if (!responseMatches(accepted, envelope)) throw new Error("maintenance response does not match its request");
    return { envelope, proof: mac(this.#responseKey, envelope).toString("hex") };
  }

  verifyResponse(request: MaintenanceRequest, value: unknown, expectedHomeId: string): MaintenanceResponse | undefined {
    const accepted = requestSchema.safeParse(request);
    const parsed = signedResponse.safeParse(value);
    if (!accepted.success || !parsed.success) return undefined;
    const { envelope, proof } = parsed.data;
    if (envelope.witness.homeId !== expectedHomeId || !responseMatches(accepted.data, envelope)) return undefined;
    if (envelope.requestDigest !== requestDigest(accepted.data)) return undefined;
    return timingSafeEqual(mac(this.#responseKey, envelope), Buffer.from(proof, "hex")) ? envelope : undefined;
  }
}

type OperatorVerifier = { read: () => string | undefined; commit: (digest: string) => undefined };
type Log = (message: string) => void;
const operatorDigest = (key: string) => createHash("sha256").update(key).digest("hex");

/** Owns the operator file/verifier change and the in-memory maintenance generation it authorizes. */
export class OperatorCredentials {
  readonly #file: string;
  readonly #verifier: OperatorVerifier;
  readonly #generateKey: () => string;
  #state: { digest: string; maintenance?: MaintenanceProofs };

  constructor(home: string, verifier: OperatorVerifier, log?: Log, generateKey = newMaintenanceNonce) {
    this.#file = join(home, "operator.key");
    this.#verifier = verifier;
    this.#generateKey = generateKey;
    const { key, digest } = this.load(log);
    this.#state = { digest, maintenance: new MaintenanceProofs(key) };
  }

  get digest(): string { return this.#state.digest; }
  get maintenance(): MaintenanceProofs | undefined { return this.#state.maintenance; }

  verify(candidate: string | undefined): boolean {
    if (!candidate || !HEX_256.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(operatorDigest(candidate), "hex"), Buffer.from(this.digest, "hex"));
  }

  private load(log?: Log): { key: string; digest: string } {
    const file = this.#file;
    const priorDigest = this.#verifier.read();
    if (!existsSync(file)) {
      if (priorDigest) throw new Error(`operator key is missing from ${file}; restore it from backup before starting Cafe, or run \`cafe operator reset --yes\` to abandon this Host's operator authority`);
      try {
        writeFileSync(file, hex256.parse(this.#generateKey()), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const key = readFileSync(file, "utf8");
    if (!hex256.safeParse(key).success) throw new Error(`invalid Cafe operator key at ${file}; restore it from backup or run \`cafe operator reset --yes\``);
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
      this.#state = { digest: this.digest };
      if (!opts.reset) throw error;
      log?.(`resetting the operator key: ${(error as Error).message}`);
    }
    if (priorDigest !== this.digest) this.#state = { digest: this.digest };
    if (!opts.reset && (!priorDigest || !timingSafeEqual(Buffer.from(operatorDigest(opts.currentKey ?? ""), "hex"), Buffer.from(priorDigest, "hex")))) {
      throw new RpcError("unauthorized", "operator key rotation requires the current local operator credential");
    }

    const key = this.#generateKey();
    const maintenance = new MaintenanceProofs(key);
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
    // The two durable writes can split. Retain legacy verification and withdraw v2 authority until
    // the verifier commit succeeds. Every offer or attempt from an earlier generation now expires.
    this.#state = { digest: this.digest };
    this.#verifier.commit(digest);
    this.#state = { digest, maintenance };
    log?.(`rotated ${this.#file}`);
  }
}
