import { describe, expect, it } from "vitest";
import { PROTOCOL_UPGRADE_GUIDE, PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { protocolAdvice, protocolRefusal } from "../packages/protocol/src/protocol-advice.ts";

// #472: one rule for what a daemon on another protocol means, read by every CLI path.
describe("protocolAdvice", () => {
  it("says nothing for the same protocol", () => {
    expect(protocolAdvice({ protocolVersion: PROTOCOL_VERSION }, true)).toBeUndefined();
  });

  it("restarts this machine's daemon when it runs an older build", () => {
    const a = protocolAdvice({ host: "pc", version: "0.2.0", protocolVersion: PROTOCOL_VERSION - 1 }, true)!;
    expect(a.restartFixes).toBe(true);
    expect(a.next).toContain("cafe daemon restart");
    expect(a.message).toBe(`pc (cafe 0.2.0) speaks protocol ${PROTOCOL_VERSION - 1}, but this cafe speaks protocol ${PROTOCOL_VERSION}`);
    expect(protocolRefusal(a)).toBe(`${a.message}\nnext: ${a.next}`);
  });

  it("reads a daemon that reports no protocol as protocol 1", () => {
    expect(protocolAdvice({ host: "old" }, true)?.message).toContain("speaks protocol 1");
  });

  it("points at this cafe command when this machine's daemon is newer", () => {
    const a = protocolAdvice({ version: "9.9.9", protocolVersion: PROTOCOL_VERSION + 1 }, true)!;
    expect(a.restartFixes).toBe(false);
    expect(a.next).toContain("this cafe command is older than this machine's daemon (cafe 9.9.9)");
  });

  it("asks for one release on every machine when the daemon is another machine's", () => {
    for (const theirs of [PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1]) {
      const a = protocolAdvice({ protocolVersion: theirs }, false)!;
      expect(a.restartFixes).toBe(false);
      expect(a.next).toContain("run the same cafe release on every machine");
      expect(a.next).toContain(PROTOCOL_UPGRADE_GUIDE);
    }
  });
});

// #472: only a person at a terminal, on this Home's own daemon, gets the automatic restart.
describe("restartsOldDaemon", async () => {
  const { restartsOldDaemon } = await import("../packages/cli/src/context.ts");
  const person = { env: {}, json: false, stdinTty: true, stderrTty: true };
  it("restarts for a person at a terminal", () => {
    expect(restartsOldDaemon(person)).toBe(true);
  });
  it("never for a script, --json, an explicit CAFE_DAEMON or an agent's shell", () => {
    expect(restartsOldDaemon({ ...person, stdinTty: false })).toBe(false);
    expect(restartsOldDaemon({ ...person, stderrTty: false })).toBe(false);
    expect(restartsOldDaemon({ ...person, json: true })).toBe(false);
    expect(restartsOldDaemon({ ...person, env: { CAFE_DAEMON: "127.0.0.1:4777" } })).toBe(false);
    expect(restartsOldDaemon({ ...person, env: { CLAUDECODE: "1" } })).toBe(false);
    expect(restartsOldDaemon({ ...person, env: { CODEX_THREAD_ID: "t" } })).toBe(false);
  });
});
