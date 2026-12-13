# Chat connectors (experimental)

[Project home](../../README.md) · [中文](connectors_zh.md)

`cafe connector` runs a Customer connector **out of process**: it turns platform messages into cafe Orders and posts the answers back. A mock connector ships for testing, and **Discord** is the first real platform.

```bash
cafe connector install packages/connector/mock   # from a source checkout
cafe connector config mock ingestPort 4899       # optional: feed events over HTTP
cafe connector start mock
curl -s -X POST 127.0.0.1:4899 -H 'content-type: application/json' \
  -d '{"channel":"demo","user":"you","eventId":"e1","text":"what does cafe do?"}'
cafe connector logs mock --follow                # heartbeats and replies
cafe connector status mock
cafe connector stop mock
```

**Discord** (needs the bot token and the **Message Content** privileged intent in the Discord Developer Portal → Bot):

```bash
cafe connector install <cafe-package>/connector/discord   # or packages/connector/discord from a checkout
cafe connector config discord token <bot token>           # stored owner-only; never echoed
cafe connector config discord allowChannels '["1234"]'    # allowlist guild/channel/user ids
cafe connector config discord allowGuilds   '["5678"]'
cafe connector start discord
cafe connector logs discord --follow
```

In a guild the bot answers only messages that mention it (`requireMention`, default on); `allowDMs` enables direct messages. Replies are posted back to the same channel, chunked to Discord's 2000-character limit; each chunk carries a stable nonce, to help Discord deduplicate retries. `allowGuilds`/`allowChannels`/`allowUsers` default to empty = allow all, so set an allowlist for a shared server. The connector installs `discord.js` into its own directory (not a cafe dependency).

**Conversations.** Messages in one channel (or DM) continue the same cafe Thread, so a follow-up keeps its context. Once the channel has been quiet for `newThreadAfterHours` (default 6, measured from the Thread's last activity), the next message starts a new Thread titled by that message. Send `/new` to start one by hand (`/new <question>` asks the question in a new Thread at once); in a guild, mention the bot first as usual.

**Attachments are opt-in.** With `cafe connector config discord allowAttachments true`, a message's files are downloaded, uploaded to the local daemon and attached to the Order; the Barista receives the message text and a local path it can open when needed. Because a message URL is attacker-controlled, a download happens only when the URL is `https` and its host is exactly in `attachmentHosts` (`cdn.discordapp.com` and `media.discordapp.net` by default), and only up to `attachmentMaxMb` (default 25). A message that is only a file is accepted when attachments are enabled.

A connector is a directory with `cafe-connector.json` (name, entry, permissions, configSchema) and an entry that uses `@cafe/connector`'s `defineConnector`. State lives in `CAFE_HOME/connector-data/<name>/`; logs in `CAFE_HOME/logs/connector-<name>.log`. `install` copies the directory and links the SDK into its `node_modules`; the SDK ships with the package (`connector/`), so a connector installed from a published cafe resolves `@cafe/connector` too. A connector runs under a supervisor: if it exits unexpectedly it is restarted with backoff, and after 5 exits within a minute it is left `crashed` (check `cafe connector logs`) instead of looping forever. Tune with `CAFE_CONNECTOR_MAX_RESTARTS` / `CAFE_CONNECTOR_WINDOW_MS` / `CAFE_CONNECTOR_BACKOFF_MS`.

[The role of a Connector compared with a Barista](../connector-vs-barista.md).
