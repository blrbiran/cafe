# Cafe (next)

<!-- Draft: rename to v<version>.md, set the title, and delete this line when the version is chosen. -->

## Upgrade

- **From 0.2.0:** upgrade the hub (`npm install -g @blrbiran/cafe`, then `cafe daemon restart`); the other machines on an encrypted network follow by themselves. The first start copies the database to `backups/` in the Cafe Home, then updates it. Conversations, agents, teams and attachments carry over.
- **From 0.1.x: go through 0.2.0 first.** Stop the daemon, run `npm install -g @blrbiran/cafe@0.2.0`, run `cafe daemon start` once, then upgrade. A Home from before 0.2.0 is refused with these steps, and its database is left as it was.
- **Going back:** 0.2.0 cannot open an updated database. Before you install 0.2.0 again, run `cafe daemon stop` and `cafe update rollback --restore`: it puts back the copy from before the update (what was written since is lost) and names the version to install.

## Fixes

- `cafe update rollback --restore` restores the newest copy the older release can open. After two attempts at an update it could restore the copy from the first one and lose what was written in between.
- One unreadable conversation no longer stops the participant index from being built.
- `cafe doctor` no longer says rules are routing while the routing model is still loading.
- `cafe daemon restart` no longer leaves the daemon stopped when the old process takes a moment to exit under launchd.
- `cafe connector install` and `cafe connector remove` check that the database can be opened before they replace or stop anything.
