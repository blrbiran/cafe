import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HostIdentity } from "@cafe/protocol";
import type { EnrollmentRequest, HostInviteRecord, NameHolder, NetworkNames } from "../packages/daemon/src/store/hosts.ts";
import { openStore } from "./harness/store.ts";

/** The hub's decision table (spec 2026-12-23 permanent Host identity §4). */
const home = () => mkdtempSync(join(tmpdir(), "cafe-host-invite-"));
const A = "01J22222222222222222222222";
const B = "01J33333333333333333333333";
const invite: HostInviteRecord = { inviteDigest: "digest", createdAt: 100, expiresAt: 200, state: "issued" };
const request: EnrollmentRequest = { inviteDigest: "digest", now: 150, requestId: "request-1", publicKeyFingerprint: "AA", sansHash: "sans", hostId: A, host: "laptop", settled: false };
const member = (change: Partial<HostIdentity> = {}): HostIdentity => ({ hostId: B, host: "mac", keyFingerprint: "BB", state: "enrolled", revision: 4, ...change });

function hub(opts: { invite?: Partial<HostInviteRecord>; members?: HostIdentity[]; online?: string[]; holders?: Record<string, NameHolder> } = {}) {
  const path = home();
  const store = openStore(path);
  for (const m of opts.members ?? []) store.hosts.putHostIdentity(m);
  store.hosts.createHostInvite({ ...invite, ...opts.invite });
  const names: NetworkNames = {
    online: (host) => !!opts.online?.includes(host),
    holder: (name, hostId) => {
      const known = store.hosts.getHostIdentityByHost(name);
      return known ? known.hostId === hostId ? undefined : { host: name, kind: "member" } : opts.holders?.[name];
    },
  };
  const join = (change: Partial<EnrollmentRequest> = {}, on = store) => {
    const r = { ...request, ...change };
    return on.commitHostEnrollment(r, names, on.hosts.plan(r, names), "CERT");
  };
  const refused = (change: Partial<EnrollmentRequest> = {}) => {
    const before = store.hosts.listHostIdentities();
    try { join(change); } catch (error) {
      expect(store.hosts.listHostIdentities()).toEqual(before);
      return error as { code: string; message: string };
    }
    throw new Error("the hub accepted it");
  };
  return { path, store, names, join, refused };
}

describe("registering the identity a machine brings", () => {
  it("registers it once and replays the same answer, also after the invitation expired", () => {
    const { path, join, refused } = hub();
    expect(join({ settled: true })).toEqual({ identity: { hostId: A, host: "laptop", keyFingerprint: "AA", state: "enrolled", revision: 1 }, certificate: "CERT", retry: false });
    expect(join({ now: 500 }, openStore(path))).toMatchObject({ identity: { hostId: A }, certificate: "CERT", retry: true });
    for (const change of [{ requestId: "other" }, { publicKeyFingerprint: "CC" }, { sansHash: "other" }]) expect(refused(change).code).toBe("invite_used");
  });

  it("refuses an expired or unknown invitation", () => {
    const { refused } = hub();
    expect(refused({ now: 200 }).code).toBe("invite_not_found");
    expect(refused({ inviteDigest: "unknown" }).code).toBe("invite_not_found");
  });

  it("gives an unused machine the next free name and never renames a settled one", () => {
    const taken: Record<string, NameHolder> = { "laptop-2": { host: "laptop-2", kind: "plaintext" } };
    expect(hub({ members: [member({ host: "laptop" })], holders: taken }).join().identity).toMatchObject({ hostId: A, host: "laptop-3" });
    expect(hub({ members: [member({ host: "laptop", state: "revoked" })] }).refused({ settled: true })).toMatchObject({ code: "host_name_taken", message: expect.stringContaining("CAFE_HOME") });
    expect(hub({ holders: { laptop: { host: "laptop", kind: "plaintext" } } }).refused({ settled: true }).message).toContain("cafe host invite --replace laptop");
    expect(hub({ holders: { laptop: { host: "mac", kind: "label" } } }).refused({ settled: true }).message).toContain("on mac (cafe host unalias laptop)");
  });

  it("lets a known machine back in with its own key only, and only when it is not connected", () => {
    const own = member({ hostId: A, host: "laptop", keyFingerprint: "AA" });
    expect(hub({ members: [own] }).join({ settled: true }).identity).toMatchObject({ hostId: A, host: "laptop", revision: 5 });
    expect(hub({ members: [own] }).refused({ publicKeyFingerprint: "CC" })).toMatchObject({ code: "host_key_changed", message: expect.stringContaining("--replace laptop") });
    // A cloned disk presents the same ID and key while the original is connected.
    expect(hub({ members: [own], online: ["laptop"] }).refused()).toMatchObject({ code: "host_online", message: expect.stringContaining("copy") });
  });

  it("readmits a removed machine only with an invitation made after the removal", () => {
    const removed = (revokedAt?: number) => member({ hostId: A, host: "laptop", keyFingerprint: "AA", state: "revoked", ...(revokedAt ? { revokedAt } : {}) });
    expect(hub({ members: [removed(99)] }).join().identity).toMatchObject({ state: "enrolled", revision: 5 });
    expect(hub({ members: [removed()] }).join().identity.state).toBe("enrolled"); // removed by an earlier release
    expect(hub({ members: [removed(100)] }).refused().code).toBe("host_revoked");
  });

  it("refuses a key that is registered under another ID", () => {
    expect(hub({ members: [member({ keyFingerprint: "AA" })] }).refused()).toMatchObject({ code: "host_key_in_use", message: expect.stringContaining("mac") });
  });
});

describe("--replace", () => {
  const back = { replaceHost: "mac", expectedHostRevision: 4, expectedKeyFingerprint: "BB" };

  it("re-keys the same machine and gives an unused one the old place", () => {
    expect(hub({ invite: back, members: [member()] }).join({ hostId: B, host: "mac", settled: true, publicKeyFingerprint: "NEW" }).identity).toMatchObject({ hostId: B, keyFingerprint: "NEW", revision: 5 });
    expect(hub({ invite: back, members: [member()] }).join().identity).toMatchObject({ hostId: B, host: "mac", keyFingerprint: "AA" });
  });

  it("refuses a settled machine with another identity, a connected one, and a binding that moved on", () => {
    expect(hub({ invite: back, members: [member()] }).refused({ settled: true }).code).toBe("host_identity_in_use");
    expect(hub({ invite: back, members: [member()], online: ["mac"] }).refused().code).toBe("host_online");
    expect(hub({ invite: back, members: [member({ revision: 5 })] }).refused().code).toBe("conflict");
  });

  it("registers a machine the hub knew only by name", () => {
    const old = { replaceHost: "laptop" };
    const holders: Record<string, NameHolder> = { laptop: { host: "laptop", kind: "plaintext" } };
    expect(hub({ invite: old, holders }).join({ settled: true }).identity).toMatchObject({ hostId: A, host: "laptop" });
    expect(hub({ invite: old, holders }).join({ host: "other" }).identity).toMatchObject({ hostId: A, host: "laptop" });
    expect(hub({ invite: old, holders }).refused({ host: "other", settled: true }).code).toBe("host_identity_in_use");
  });

  it("withdraws the certificate an earlier invitation handed out", () => {
    const { store, names, join } = hub();
    join();
    store.hosts.createHostInvite({ ...invite, inviteDigest: "second", replaceHost: "laptop", expectedHostRevision: 1, expectedKeyFingerprint: "AA" });
    join({ inviteDigest: "second", publicKeyFingerprint: "NEW" });
    expect(() => store.hosts.plan(request, names)).toThrow(expect.objectContaining({ code: "credential_superseded" }));
    expect(store.hosts.getInviteRedemption("digest")).toMatchObject({ state: "superseded", supersededByHostId: A });
    expect(store.hosts.getInviteRedemption("digest")!.certificate).toBeUndefined();
  });
});

it("tells a machine that was registered under a free name, and used alone since, how to go on", () => {
  const { refused } = hub({ members: [member({ hostId: A, host: "laptop-2", keyFingerprint: "AA" })] });
  const error = refused({ settled: true });
  expect(error).toMatchObject({ code: "host_name_taken", message: expect.stringContaining("CAFE_HOME") });
  expect(error.message).not.toContain("cafe host invite");
});

it("decides again when it commits: a name taken while the certificate was signed is a conflict", () => {
  const { store, names } = hub();
  const planned = store.hosts.plan(request, names);
  store.hosts.putHostIdentity(member({ host: "laptop" }));
  expect(() => store.commitHostEnrollment(request, names, planned, "CERT")).toThrow(expect.objectContaining({ code: "conflict" }));
  expect(store.hosts.getHostIdentity(A)).toBeUndefined();
});
