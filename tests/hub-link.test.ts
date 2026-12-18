import { expect, it } from "vitest";
import { hubLink } from "@cafe/protocol";

/** #428: one classification of this machine's hub for the CLI, both doctors and the Web. */
it("classifies the hub link in one order: self, online, refused, local, offline, unknown", () => {
  const refusal = { code: "host_revoked", message: "removed", next: "cafe host invite --replace pc1" };
  expect(hubLink({ isRoot: true, rootRefusal: refusal })).toEqual({ kind: "self" });
  // A refusal left over from before a reconnect never outranks being online.
  expect(hubLink({ rootOnline: true, root: "hub:4777", rootRefusal: refusal })).toEqual({ kind: "online", hub: "hub:4777" });
  expect(hubLink({ rootOnline: false, rootExpected: true, rootRefusal: refusal })).toEqual({ kind: "refused", refusal });
  expect(hubLink({ rootOnline: false, rootExpected: false })).toEqual({ kind: "local" });
  expect(hubLink({ rootOnline: false, rootExpected: true, rootLastSeenAt: 5 })).toEqual({ kind: "offline", lastSeenAt: 5 });
  // An older daemon that does not report an expectation: a configured or discovered hub is offline…
  expect(hubLink({ rootOnline: false, rootConnected: "10.0.0.2:4777" })).toEqual({ kind: "offline", hub: "10.0.0.2:4777" });
  // …and with no evidence at all the status is unknown, not "local".
  expect(hubLink({ rootOnline: false })).toEqual({ kind: "unknown" });
});
