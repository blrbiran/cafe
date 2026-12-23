import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hostSlug, isAddressLabel } from "@cafe/protocol/names";
import { cafeHome, isNetworkToken, isTokenPlaceholder, loadConfig, patchConfig, TOKEN_REQUIREMENT, type CafeConfig } from "../../daemon/src/config.ts";
import { homeHostId, newHostId, pendingIdentity, readHomeRecords, type PendingJoin } from "../../daemon/src/home-identity.ts";
import { parseSavedRootAddress, ROOT_ADDRESS_REQUIREMENT, TLS_INVITE_NEXT } from "../../daemon/src/net/addresses.ts";
import { EMPTY_HOME } from "../../daemon/src/store/hosts.ts";
import { discoverTls, enrollHostFromRoot, tlsAddressOf } from "../../daemon/src/tls/bootstrap.ts";
import { fingerprintOf, generateHostKeyPair, hostIdFromCertificate, issuedBy, keyFingerprintOf, keyFingerprintOfPublicKey, localAddresses, sanList } from "../../daemon/src/tls/certs.ts";
import { caKeyPathOf, ensureCaAsync, readLeaf, tlsPaths, writeLeaf } from "../../daemon/src/tls/store.ts";
import { normalizeFingerprint, parseCaFingerprint } from "../../daemon/src/tls/trust.ts";
import { lockHolder, out, ownDaemonRunning } from "./context.ts";
import { CliError, PlainCliError } from "./errors.ts";
import { restartDaemon } from "./hub.ts";
import { captureHome, type LocalInstance } from "./local-management.ts";

/** `cafe connect` (spec 2026-12-23 permanent Host identity §5). */

const RELEASE_LINE = "this machine runs its hub's cafe release and follows it by itself when the hub moves to a newer one (cafe update follow does it at once)";
const LINK_WAIT_MS = 10_000;

interface Hub { address: string; token: string; pin?: string }

/** The config is saved by then: a daemon of another Home on this port must not turn that into an error. */
const running = () => ownDaemonRunning().catch(() => false);
const applyNext = async () => (await running())
  ? "next: cafe daemon restart (the running daemon picks up the new network on restart)"
  : "next: cafe daemon start";

export async function connectToHub(addr: string, o: { token?: string; caFingerprint?: string; invite?: string }): Promise<void> {
  const token = o.token;
  if (!token) throw new PlainCliError("bad_request", "--token is required\nnext: run cafe config get token on the hub, then cafe connect with that token");
  // #247: Web join commands spell credentials as placeholders. A literal paste must fail before
  // any write, or the Host records a token that can never authenticate.
  if (isTokenPlaceholder(token)) {
    throw new PlainCliError("bad_request", "--token still contains the placeholder (TOKEN)\nnext: run cafe config get token on the hub, then pass the real value");
  }
  if (!isNetworkToken(token)) throw new CliError("bad_request", TOKEN_REQUIREMENT);
  const address = parseSavedRootAddress(addr);
  if (!address) throw new CliError("bad_request", `${ROOT_ADDRESS_REQUIREMENT}\nnext: cafe connect --help`);
  const home = cafeHome();
  const config = loadConfig(home);
  // #256: a Root must never be made into a child of itself (or of anyone). Checked before any
  // write so the config cannot drift into "mode: daemon pointing at this machine".
  if (config.mode === "root") {
    throw new PlainCliError("is_root", "this machine is a Root (config mode: root); cafe connect would demote it to a daemon pointed at another Root\nnext: if it should leave its own network, run cafe config set mode daemon first, then cafe connect again");
  }
  // Validate the pin before writing anything: a bad pin must not leave a half-configured Host.
  const pin = o.caFingerprint === undefined ? undefined : parseCaFingerprint(o.caFingerprint);
  if (o.caFingerprint !== undefined && !pin) {
    throw new PlainCliError("bad_request", "--ca-fingerprint must be a SHA-256 fingerprint (64 hex digits)\nnext: run cafe root show on the hub");
  }
  const hub: Hub = { address, token, ...(pin ? { pin } : {}) };
  if (o.invite) return joinWithInvitation(home, config, hub, o.invite.trim());

  // #256: without an invitation we cannot enrol, so this branch is "an already-enrolled machine
  // points at a new address/token". Writing mode/root/token for a machine that has no leaf or
  // rootHostId would leave a config that looks configured but can never connect (no cert, no CA).
  const member = config.security.tls.rootHostId;
  if (!member || !readLeaf(home, config.host)) {
    throw new PlainCliError("not_enrolled", "this machine has not joined a Root yet. Without an invitation there is no certificate to connect with, so nothing was written.\nnext: run cafe host invite on the hub, then cafe connect with --invite <code>");
  }
  saveHub(home, hub, member);
  out(`saved root ${address}${pin ? ` with CA pin ${pin}` : ""}\n${await applyNext()}`,
    { mode: "daemon", root: address, restartRequired: true, ...(pin ? { caFingerprint: pin } : {}) });
}

/** Save the hub under the config lock; `joined` also publishes the credentials inside it. */
function saveHub(home: string, hub: Hub, expectedMember: string | undefined, joined?: { host: string; rootHostId: string; publish(): void }): void {
  patchConfig(home, (raw) => {
    if (raw.mode === "root") throw new CliError("bad_config", "this Home is now configured as a Root; no join settings were saved");
    if (raw.security?.tls?.rootHostId !== expectedMember) {
      throw new CliError("bad_config", "this Home's Root binding changed while preparing the join; no join settings were saved");
    }
    joined?.publish();
    return [
      [["mode"], "daemon"], [["root"], hub.address], [["token"], hub.token],
      ...(hub.pin ? [[["security", "tls", "caFingerprint"], hub.pin]] as const : []),
      ...(joined ? [[["host"], joined.host], [["security", "mode"], "tls"], [["security", "tls", "rootHostId"], joined.rootHostId]] as const : []),
    ];
  });
}

async function joinWithInvitation(home: string, config: CafeConfig, hub: Hub, invite: string): Promise<void> {
  const { address, pin } = hub;
  const member = config.security.tls.rootHostId;
  // #247 review: a supplied pin must agree with the CA this Host already trusts. Writing a
  // mismatched pin would "succeed" here and then fail every daemon restart (bootstrapCa).
  if (pin && member) {
    const localCa = await ensureCaAsync(home, { create: false, ...(config.security.tls.ca ? { caPath: config.security.tls.ca } : {}) });
    if (localCa && normalizeFingerprint(localCa.fingerprint256) !== normalizeFingerprint(pin)) {
      throw new PlainCliError("ca_mismatch", `CA fingerprint mismatch: this Host already trusts CA ${localCa.fingerprint256}, but --ca-fingerprint names ${pin}`);
    }
  }
  // #247/#427: whether this machine may (re)join is the hub's decision, so a real code is always
  // redeemed. Only a code that cannot be redeemed (the Web template's placeholder, or one the hub no
  // longer knows) falls back to re-pointing an already-enrolled machine.
  const repoint = async (reason: string) => {
    saveHub(home, hub, member);
    out(`${reason}; this machine already belongs to the Root at ${address}; saved that address and the new token\n${await applyNext()}`,
      { mode: "daemon", root: address, restartRequired: true, alreadyEnrolled: true, rootHostId: member, ...(pin ? { caFingerprint: pin } : {}) });
  };
  if (/^<[^>]*>$/.test(invite) || /^(TOKEN|CODE)$/i.test(invite)) {
    if (member && config.mode === "daemon" && config.root === address) return repoint("the invitation is still the placeholder (CODE)");
    throw new PlainCliError("bad_request", "--invite still contains the placeholder (CODE)\nnext: run cafe host invite on the hub, then pass the real code");
  }
  if (!/^[0-9a-f]{64}$/.test(invite)) throw new PlainCliError("bad_request", "--invite must be the 64-hex code that cafe host invite printed\nnext: run cafe host invite on the hub, then pass the real code");

  const discovered = await discoverTls(address, { timeoutMs: 10_000 });
  if (discovered.plaintext) throw new CliError("tls_required", `the Root at ${address} uses plaintext; Host invitations require TLS\nnext: ${TLS_INVITE_NEXT}`);
  if (!discovered.ca || !discovered.rootHostId) throw new CliError("enrollment_unavailable", `the server at ${address} did not provide the Root's TLS enrollment identity\nnext: check cafe doctor on the Root, then request a new invitation`);
  const { ca: rootCa, rootHostId } = discovered;
  const fingerprint = fingerprintOf(rootCa);
  if (member && member !== rootHostId) throw new PlainCliError("ca_mismatch", "this Host is configured for a different Root Host identity");
  const expectedPin = pin ?? (config.mode === "daemon" && config.root ? config.security.tls.caFingerprint : undefined);
  if (expectedPin && fingerprint !== normalizeFingerprint(expectedPin)) throw new PlainCliError("ca_mismatch", `CA fingerprint mismatch: expected ${expectedPin}, got ${fingerprint}`);
  const rootTls = await tlsAddressOf(address, { ca: rootCa });

  const leaf = readLeaf(home, config.host);
  const records = readHomeRecords(home, config.host);
  const ownId = homeHostId(leaf, records.storedHostId, !!member);
  // The name of a used Home is fixed; an unused one still gets a name a network can use.
  const host = records.settled || member ? config.host : hostSlug(config.host);
  const request = await pendingJoin(home, config, { host, invite, fingerprint, rootHostId, member: !!member, ownId, leaf });
  let answer: Awaited<ReturnType<typeof enrollHostFromRoot>>;
  try {
    answer = await enrollHostFromRoot(rootTls, rootCa, hub.token, {
      rootHostId, inviteCode: invite, requestId: request.requestId, privateKey: request.privateKey, publicKey: request.publicKey, sans: request.sans,
      hostId: request.hostId, host: request.host, settled: records.settled,
    });
  } catch (err) {
    if ((err as { code?: string }).code === "invite_not_found" && member && leaf) return repoint("the Root no longer knows this invitation (used up or expired)");
    const { code, message } = err as { code?: string; message: string };
    throw code ? new CliError(code, message) : err;
  }
  if (!isAddressLabel(answer.host) || answer.host.length > 64 || !answer.cert || !answer.hostId ||
      hostIdFromCertificate(answer.cert) !== answer.hostId || !issuedBy(rootCa, answer.cert) ||
      keyFingerprintOf(answer.cert) !== keyFingerprintOfPublicKey(request.publicKey)) {
    throw new PlainCliError("enrollment_failed", "the Root returned a certificate without the matching Host identity or public key");
  }
  // A repeated answer may be older than the certificate renewed since.
  const cert = answer.retry && leaf && issuedBy(rootCa, leaf.cert) && hostIdFromCertificate(leaf.cert) === answer.hostId &&
    keyFingerprintOf(leaf.cert) === keyFingerprintOf(answer.cert) ? leaf.cert : answer.cert;
  const scope = captureHome(home);
  // Walkthrough P3-7/P2-3: running the same command again on a member changes nothing: rewriting
  // config.yml would put back the address typed here over the one the hub has since announced.
  if (answer.retry && member && config.mode === "daemon" && config.host === answer.host && config.token === hub.token &&
      config.security.tls.caFingerprint === fingerprint && leaf && ownId === answer.hostId && keyFingerprintOf(leaf.cert) === keyFingerprintOf(answer.cert)) {
    const already = { mode: "daemon", root: config.root ?? address, alreadyEnrolled: true, hostId: answer.hostId, rootHostId };
    // The first run may have ended after saving and before the restart: its daemon is still on its own.
    if (lockHolder(home) && !(await scope.probe().catch(() => undefined))?.instance?.health.rootOnline) {
      const link = await applyJoin(scope, false);
      out(`this machine already belongs to that network as ${config.host}; its daemon was not connected and has been restarted\n${linkLine(link)}`,
        { ...already, restarted: link.restarted, connected: link.connected, restartRequired: !link.restarted });
      return;
    }
    out(`this machine already belongs to that network as ${config.host}; nothing to change${await running() ? "" : "\nnext: cafe daemon start"}`,
      { ...already, unchanged: true });
    return;
  }

  const renamed = answer.host !== config.host || answer.hostId !== (ownId ?? request.hostId);
  let stopped = false;
  if (renamed) {
    const refuse = () => new CliError("host_identity_changed", `this machine already has conversations or teams as ${config.host}, but the hub registered it as ${answer.host}; nothing was changed here\nnext: ${EMPTY_HOME}`);
    if (records.settled) throw refuse();
    // The running daemon could record its first conversation under the old identity until it stops.
    if (lockHolder(home)) stopped = await scope.stop();
    if (readHomeRecords(home, config.host).settled) {
      if (stopped) await scope.start();
      throw refuse();
    }
  }
  try {
    saveHub(home, { ...hub, pin: fingerprint }, member, { host: answer.host, rootHostId, publish: () => {
      writeLeaf(home, answer.host, { cert, key: request.privateKey });
      installHubCa(loadConfig(home).security.tls.ca ?? tlsPaths(home, answer.host).caPath, rootCa);
    } });
  } catch (err) {
    if (stopped) await scope.start();
    throw err;
  }

  const link = await applyJoin(scope, stopped);
  const earlier = readHomeRecords(home, answer.host).conversations(answer.hostId);
  const lines = [`joined the network as ${answer.host} through the Root at ${address}`, RELEASE_LINE];
  if (earlier && !member) lines.push(`${earlier} earlier conversation${earlier === 1 ? "" : "s"} on this machine will also show on the hub`);
  lines.push(linkLine(link));
  out(lines.join("\n"), {
    mode: "daemon", root: address, hostId: answer.hostId, host: answer.host, rootHostId, caFingerprint: fingerprint,
    restarted: link.restarted, connected: link.connected, restartRequired: !link.restarted, earlierConversations: earlier,
  });
}

const linkLine = (link: Awaited<ReturnType<typeof applyJoin>>) => !link.restarted ? "next: cafe daemon start"
  : link.connected ? "connected to the hub"
  : `${link.reason ?? "not connected to the hub yet; it keeps trying by itself"}\nnext: cafe daemon status`;

/** Reuse the saved request of this invitation unless this Home has since gained another identity. */
async function pendingJoin(home: string, config: CafeConfig, now: {
  host: string; invite: string; fingerprint: string; rootHostId: string; member: boolean; ownId: string | undefined; leaf: { cert: string; key: string } | undefined;
}): Promise<PendingJoin> {
  const dir = join(home, "tls");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `enroll-${createHash("sha256").update(now.invite).digest("hex")}.json`);
  const read = () => JSON.parse(readFileSync(path, "utf8")) as PendingJoin;
  if (existsSync(path)) {
    const saved = read();
    if (saved.fingerprint !== now.fingerprint || saved.rootHostId !== now.rootHostId) throw new PlainCliError("ca_mismatch", "the previous enrollment attempt pinned a different Root");
    const sameKey = !now.leaf || keyFingerprintOf(now.leaf.cert) === keyFingerprintOfPublicKey(saved.publicKey);
    // A member may have been registered under another ID or slug than it asked for; its key tells.
    const sameIdentity = now.member || (saved.host === now.host && (!now.ownId || saved.hostId === now.ownId));
    if (sameKey && sameIdentity && saved.hostId) return saved;
    rmSync(path);
  }
  // An earlier invitation may have registered this Home although its answer was lost.
  const known = now.leaf ? undefined : pendingIdentity(home, now.host);
  const earlier = !now.ownId || known?.hostId === now.ownId ? known : undefined;
  const keys = now.leaf
    ? { privateKey: now.leaf.key, publicKey: createPublicKey(now.leaf.key).export({ format: "pem", type: "spki" }).toString() }
    : earlier ? { privateKey: earlier.privateKey, publicKey: earlier.publicKey } : await generateHostKeyPair();
  const pending: PendingJoin = {
    ...keys, hostId: now.ownId ?? earlier?.hostId ?? newHostId(), host: now.host, requestId: randomBytes(32).toString("hex"),
    sans: sanList({ host: now.host, advertise: config.advertise, lan: localAddresses(), extra: config.security.tls.sans }),
    fingerprint: now.fingerprint, rootHostId: now.rootHostId,
  };
  try { writeFileSync(path, JSON.stringify(pending), { mode: 0o600, flag: "wx", flush: true }); }
  catch (err) {
    // The same command is running twice: both send the request that was saved first.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return read();
  }
  return pending;
}

/** Put the hub's CA in place. This Home's own CA is kept beside it: its key must not pair with the hub's certificate. */
function installHubCa(caFile: string, rootCa: string): void {
  const keyFile = caKeyPathOf(caFile);
  if (existsSync(keyFile)) {
    const base = keyFile.slice(0, -".key".length);
    let kept = `${base}-before-join`;
    for (let n = 2; existsSync(`${kept}.key`); n++) kept = `${base}-before-join-${n}`;
    if (existsSync(caFile)) copyFileSync(caFile, `${kept}.crt`);
    renameSync(keyFile, `${kept}.key`);
  }
  mkdirSync(join(caFile, ".."), { recursive: true });
  writeFileSync(caFile, rootCa, { mode: 0o644 });
}

/** A running daemon is restarted into the network; one that was not running is left for the person to start. */
async function applyJoin(scope: ReturnType<typeof captureHome>, stopped: boolean): Promise<{ restarted: boolean; connected: boolean; reason?: string }> {
  let instance: LocalInstance | undefined;
  try {
    if (stopped) instance = await scope.start();
    // The lock, not the port: a daemon of another Home may be the one answering there.
    else if (!lockHolder(scope.home)) return { restarted: false, connected: false };
    else instance = await restartDaemon(scope);
  } catch (err) {
    const { code, message } = err as { code?: string; message: string };
    throw new CliError(code ?? "restart_failed", `this machine joined the network and that is saved, but its daemon did not restart: ${message.split("\nnext: ")[0]}\nnext: cafe daemon ${stopped ? "start" : "restart"}`);
  }
  let health = instance.health;
  for (const until = Date.now() + LINK_WAIT_MS; !health.rootOnline && !health.rootRefusal && Date.now() < until;) {
    await sleep(100);
    health = (await scope.probe().catch(() => undefined))?.instance?.health ?? health;
  }
  return { restarted: true, connected: !!health.rootOnline, ...(health.rootRefusal ? { reason: String(health.rootRefusal.message) } : {}) };
}
