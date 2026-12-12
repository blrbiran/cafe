# Fresh service install recovery

The independent review of [the design](../specs/2026-12-12-cafe-install-transaction-design.md) requires storage, process and manager state to be checked together. This plan implements the first recovery case from [the parent spec](../../specs/cafe-service-install-recovery.md). A native launchd bootstrap rejects a fresh definition and readback still proves no job was loaded. Loaded or unverifiable candidates and systemd partial enable require separate platform evidence.

1. Test fresh launchd bootstrap failure with a real Home and simulated manager readback. Verify the installer writes the requested role before bootstrap, then restores the prior bytes and mode or removes a newly created config. Also simulate a concurrent edit and a loaded candidate.
2. Take the job lock, identify any running Home, stop it, and take the writer lease before taking the config pre-image and changing role. Release before bootstrap so the managed daemon can start.
3. On a fresh launchd failure, check the writer lease and manager absence again. Remove only this unchanged candidate definition. Restore only the config written by this operation, matching the file identity and contents. Preserve the original error and make incomplete recovery visible in the CLI error envelope.
4. Run focused installer and ownership tests. Verify the native failure in a unique disposable job when the environment permits. Owned-job compensation and Linux partial enable remain separate. No change to preview or service installation under the user's fixed job label during testing.
