import { rmSync } from "node:fs";
import { join } from "node:path";
import { preferRelease } from "@cafe/protocol/version";
import { RpcError } from "@cafe/protocol/peer";
import type { Handover } from "./handover.ts";
import { HubError, fetchHubRelease, readHubRelease, type HubConnection, type HubRelease } from "./hub-client.ts";
import { createMaintenanceScratch } from "./maintenance-lock.ts";
import { stageRelease } from "./stage.ts";
import { readUpdateState, updateState } from "./state.ts";

/** What following the hub needs from the daemon (injected: tests run it with a fake hub). */
export interface FollowHost {
  home: string;
  /** The release this process runs and the protocol it speaks. */
  version: string;
  protocol: number;
  handover: Handover;
  /** Why this machine cannot follow its hub (plaintext, no pinned hub, …), or undefined: then `hub()`. */
  blocked(): string | undefined;
  hub(): Promise<HubConnection>;
  log(message: string): void;
  /** Tests pass fakes for the hub client. */
  read?: (hub: HubConnection) => Promise<HubRelease>;
  fetch?: (hub: HubConnection, release: HubRelease, file: string) => Promise<void>;
}

export type FollowTrigger = "handshake" | "refused" | "manual";

/** Why a machine has nothing to follow (a hub, or a machine on its own): not something to fix. */
export const NOT_A_CHILD = "this machine does not use a hub";

/** What one check did: nothing to do, or which release a handover started for. */
export type FollowOutcome =
  | { kind: "current" | "newer_here" | "held" | "busy"; hub?: HubRelease }
  | { kind: "started"; hub: HubRelease; to: string }
  | { kind: "blocked"; reason: string }
  | { kind: "failed"; error: string; transient: boolean };

const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];

/**
 * Round 172 (#27 A2, spec §3.5): a child daemon follows its hub's release by itself. A check after
 * every uplink handshake and every `protocol_mismatch` refusal; one at a time; transient failures back
 * off (1 → 30 min, not reset by a new handshake, retried by a timer); a release that failed here or that
 * a person rolled back from is held (`update.json` `hold`) until the hub runs another or a person asks.
 */
export class FollowController {
  /** The hub's release, from the last successful check. */
  hub?: HubRelease;
  blockedReason?: string;
  lastError?: { at: number; error: string };
  private running = false;
  private lastRefusedCheck = 0;
  private failures = 0;
  private notBefore = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly host: FollowHost;

  constructor(host: FollowHost) {
    this.host = host;
  }

  stop(): void {
    clearTimeout(this.retry);
  }

  /** This machine follows its hub by itself now (a child that can fetch and replace itself). */
  follows(): boolean {
    return this.host.blocked() === undefined;
  }

  async check(trigger: FollowTrigger): Promise<FollowOutcome> {
    const { host } = this;
    if (this.running) return { kind: "busy" };
    // A handover is in flight, or this process is a trial not yet promoted (its rollback's hold is not
    // written yet): never start another. The trial checks again once promoted.
    if (readUpdateState(host.home).trial) return { kind: "busy" };
    // A handover already waits for a quiet moment (or the maintenance lock): do not fetch it again (review I4).
    if (host.handover.status.state !== "idle") return { kind: "busy" };
    if (trigger !== "manual" && Date.now() < this.notBefore) return { kind: "busy" };
    // A refused uplink retries every few seconds: one check a minute is enough for those. A completed
    // handshake is rare (the hub restarted, the network came back) and always checks.
    if (trigger === "refused") {
      if (Date.now() < this.lastRefusedCheck + 60_000) return { kind: "busy" };
      this.lastRefusedCheck = Date.now();
    }
    const reason = host.blocked();
    this.blockedReason = reason;
    if (reason) return { kind: "blocked", reason };
    this.running = true;
    // Set once this check read the hub's release: only a failure after that can hold that release, and
    // only that one (code review I3); anything before it (no address, a refused connection) is retried.
    let release: HubRelease | undefined;
    try {
      const hub = await host.hub().catch((error: unknown) => {
        throw new HubError("hub_unreachable", `could not reach the hub: ${(error as Error).message}`, true);
      });
      release = await (host.read ?? readHubRelease)(hub);
      this.hub = release;
      const own = { version: host.version, protocol: host.protocol };
      const target = { version: release.version, protocol: release.protocolVersion };
      if (!preferRelease(target, own, { builds: true })) {
        this.succeeded();
        return { kind: release.version === host.version ? "current" : "newer_here", hub: release };
      }
      if (trigger !== "manual" && readUpdateState(host.home).hold?.version === release.version) {
        this.succeeded();
        return { kind: "held", hub: release };
      }
      const scratch = createMaintenanceScratch(host.home, "cafe-follow-");
      try {
        const file = join(scratch, "release.tgz");
        await (host.fetch ?? fetchHubRelease)(hub, release, file);
        const announced = release;
        const { to } = await host.handover.start(
          async () => {
            const staged = await stageRelease(host.home, { file, sha256: announced.sha256, protocol: announced.protocolVersion, ownProtocol: host.protocol });
            if (staged.version !== announced.version) throw new Error(`bad_package: the hub announced cafe ${announced.version} but sent ${staged.version}`);
            return staged;
          },
          {
            reason: "follow",
            // Refused by the hub: nothing crosses the link, so now. The same protocol: when idle.
            waitQuiet: trigger !== "manual" && release.protocolVersion === host.protocol,
            onFailed: (error) => this.failed(error, true),
          },
        );
        this.succeeded();
        host.log(`following the hub to cafe ${to} (it runs ${release.version}, this machine ${host.version})`);
        return { kind: "started", hub: release, to };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    } catch (error) {
      const transient = error instanceof HubError ? error.transient : !release || (error instanceof RpcError && error.code === "update_busy");
      this.failed(error as Error, transient, release?.version);
      return { kind: "failed", error: (error as Error).message, transient };
    } finally {
      this.running = false;
    }
  }

  private succeeded(): void {
    this.failures = 0;
    this.notBefore = 0;
    this.lastError = undefined;
  }

  /** A transient failure backs off and retries by itself; any other holds that hub release. */
  private failed(error: Error, transient: boolean, version?: string): void {
    this.lastError = { at: Date.now(), error: error.message };
    this.host.log(`following the hub: ${error.message}`);
    if (!transient && version) {
      updateState(this.host.home, (s) => ({ ...s, hold: { version, reason: "failed", at: Date.now(), error: error.message } }));
      return;
    }
    if (!transient) return;
    const wait = BACKOFF_MS[Math.min(this.failures++, BACKOFF_MS.length - 1)]!;
    this.notBefore = Date.now() + wait;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.check("handshake"), wait);
    this.retry.unref?.();
  }
}
