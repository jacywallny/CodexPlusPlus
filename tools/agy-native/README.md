# AGY native account companion preview

This Windows preview integrates with the user's optional Antigravity Context Viewer (Prism edition) 0.9.5. Codex++ handles a local selection only. The plugin owns its own authorized Google accounts, confirmation dialog, restart, sign-in and verification. No gateway or Codex++ subscription token is involved. It does not import the manager's gateway accounts. Use the plugin's own account manager to add accounts.

## Isolated testing

- Use the Windows amd64 release of the plugin at https://github.com/jacywallny/antigravity-context-viewer-prism/releases/tag/v0.9.5. Verify SHA-256 86210f39641976f2b2637a77316df4bd896a3fcce940e89fde768899f39f478d before extracting.
- Run `node tools/agy-native/prepare-companion.cjs <extracted-plugin> <new-staging-directory>`. It verifies the expected plugin entry points and writes a separate plugin copy. It does not install into AGY. Use only a disposable AGY/profile copy and the plugin's isolated install workflow for validation. A separate HOME on Windows does not isolate Credential Manager. Use injected test doubles for credentials and never switch a real account in a simulation.
- Run `node --test tools/agy-native/companion.test.cjs` for offline protocol, safety and catalog checks.
- In the manager select Antigravity, Direct, Native sign-in. An existing provider must be explicitly disconnected and the app restarted before native selection. A single switch action prompts for the target in AGY. The manager waits for a new desktop session with matching verified identity. The old session, a stale response, a cancelled operation or a missing target cannot confirm a switch.
- If the companion is unavailable, use AGY's built-in sign-in. Do not manually edit credentials. If the sign-in cannot be verified after restart, check the account in AGY before continuing. Uninstalling or updating Context Viewer can remove the optional companion.

The mailbox under `~/.gemini/antigravity/codex-plus-native-v1` uses short-lived request files, opaque IDs and masked labels. No login material is exported. The app menu comes from GetUserStatus for the current user only. Gateway subscription discovery uses fetchAvailableModels separately. The 2.40.0 catalog version was verified for the Windows 2.40 client. Different account plans and later versions can have different models.
