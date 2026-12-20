import { PROTOCOL_UPGRADE_GUIDE, PROTOCOL_VERSION } from "@cafe/protocol/version";

/**
 * #472 (Round 170): the one place that says what a daemon on another protocol means and what to do.
 * `requireProtocol()` (every request), `cafe daemon status` and `cafe doctor` all read it, so the
 * `--json` code, the text and the next step cannot drift apart.
 *
 * - This machine's daemon on an OLDER protocol: it still runs the previous build (the CLI runs the
 *   files on disk, so a `git pull` or reinstall changes it at once); restarting it fixes it.
 * - This machine's daemon on a NEWER protocol: this cafe command is the old one.
 * - Another machine's daemon: the network has to run one release; upgrade every machine together.
 */
export type ProtocolAdvice = {
  /** What is wrong, without the `protocol_mismatch:` code prefix. */
  message: string;
  next: string;
  /** Restarting this machine's daemon on this build fixes it. */
  restartFixes: boolean;
};

export function protocolAdvice(h: { host?: string; version?: string; protocolVersion?: number }, local: boolean): ProtocolAdvice | undefined {
  const theirs = typeof h.protocolVersion === "number" ? h.protocolVersion : 1;
  if (theirs === PROTOCOL_VERSION) return undefined;
  const message = `${h.host ?? "this daemon"} (cafe ${h.version ?? "unknown"}) speaks protocol ${theirs}, but this cafe speaks protocol ${PROTOCOL_VERSION}`;
  if (local && theirs < PROTOCOL_VERSION) {
    return { message, next: "this machine's daemon still runs an older build: cafe daemon restart", restartFixes: true };
  }
  if (local) {
    return { message, next: `this cafe command is older than this machine's daemon (cafe ${h.version ?? "unknown"}): run the cafe build the daemon runs`, restartFixes: false };
  }
  return { message, next: `run the same cafe release on every machine and restart their daemons (see ${PROTOCOL_UPGRADE_GUIDE})`, restartFixes: false };
}

/** The text a refused request reports: the message, then the next step on its own `next:` line. */
export function protocolRefusal(advice: ProtocolAdvice): string {
  return `${advice.message}\nnext: ${advice.next}`;
}
