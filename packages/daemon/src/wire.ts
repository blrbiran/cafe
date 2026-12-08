import type { ThreadEnvelope } from "@cafe/protocol";

/**
 * Round 92 (#319 v9): one JSON encoding per published event, shared by every receiver.
 *
 * A published envelope is a journal record and is never mutated afterwards, so its encoding can be
 * keyed by object identity. Only `publishedJson` fills the cache (at publication); readers that may
 * see other envelopes (SSE replay of store pages) fall back to encoding them, so an envelope built
 * elsewhere can never be served a stale string.
 */
const encoded = new WeakMap<ThreadEnvelope, string>();

/** The encoding of an envelope being published now; later calls with the same object reuse it. */
export function publishedJson(env: ThreadEnvelope): string {
  let json = encoded.get(env);
  if (json === undefined) {
    json = JSON.stringify(env);
    encoded.set(env, json);
  }
  return json;
}

/** The envelope's JSON: the published encoding when there is one, otherwise a fresh encoding. */
export function envelopeJson(env: ThreadEnvelope): string {
  return encoded.get(env) ?? JSON.stringify(env);
}
