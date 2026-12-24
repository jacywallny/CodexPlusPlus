# Built-in AGY native accounts · Windows preview

Codex++ now includes the account UI and lifecycle in `crates/codex-plus-core/src/gateway/agents/agy/native/`. No Prism installation, ASAR change, injected script, mailbox or Codex++ gateway is needed. Do not install the old companion alongside this build. The files in this tools directory document the earlier prototype and are not loaded at runtime. The protocol and account lifecycle reference [Antigravity Context Viewer Prism 0.9.5](https://github.com/jacywallny/antigravity-context-viewer-prism/tree/v0.9.5), see [MIT notice](PRISM-LICENSE).

In Antigravity → Connections and providers → Direct, restore native sign-in and restart AGY if a third-party provider is selected. Sign in to a personal account in AGY. Use Add Google account for each desired account, including the current one if you plan to switch back. Authorization is separate from gateway subscriptions, uses the system browser with consent and PKCE, and is stored with Windows user encryption. Removing an entry forgets that authorization locally. It does not sign out of AGY or revoke Google access.

Switching requires your explicit confirmation. Save drafts first. Codex++ checks for one desktop window and idle activity and requests a normal close. It cannot inspect every unsaved editor or composer. The account is shared with CLI and IDE clients. The app verifies a new session and matching identity after restart. If startup fails with the app closed, the original login is restored only when no other login has replaced it. If verification fails while AGY is open, inspect AGY, then refresh. No forced shutdown or fallback token file is used.

For offline validation use the Windows CI native tests with mock OAuth, local RPC fixtures and an in-memory desktop login store. Setting `CODEX_PLUS_AGY_USER_DATA_DIR` disables real native account actions. Changing HOME alone does not isolate Windows sign-in. Use a separate Windows user or VM for authorized integration trials. A real Google account test is still outstanding.

## Windows AGY 2.40 and later

The built-in browser flow uses the Classic client by default. An operator who already has an authorized Unified OAuth configuration can provide the matching client through the manager process environment (`CODEX_PLUS_AGY_UNIFIED_CLIENT_ID` and `CODEX_PLUS_AGY_UNIFIED_CLIENT_SECRET`). Keep these values in protected configuration. Incomplete or unrecognized pairs stop login. Each saved authorization retains its own client type on refresh. Re-authorizing the same email replaces its previous local authorization. Codex++ does not load credentials from Prism, gateway accounts or the AGY executable.

Based on [Context Viewer #275](https://github.com/elviscjn-cjn/antigravity-context-viewer/issues/275), [v1.0.27](https://github.com/elviscjn-cjn/antigravity-context-viewer/commit/2ea85655e5e733afe8cd98fd7d75e38e41e59029) and [Prism Windows](https://github.com/jacywallny/antigravity-context-viewer-prism/commit/13948f7a6cff4a0b2567ab015140a50d130bd4d4). The desktop version comes from the installation, independent of the catalog version. The selected Windows credential and session marker must agree with the running host. During a switch, the inactive credential slot (including any `credential-user-scope` variant), stale fallback token file, and `app_storage.json` (`agy.onboarding.lastLoginUsername`) are synchronized and restored if launch fails. Nonempty markers that would require removal, a missing active Windows login, and inconsistent identity stop the switch. No new plaintext copies are created. A new desktop and hub, matching GetUserStatus email and continuity of the selected authorization are required. If AGY shows sign-in, use the official client and recheck the account.

## Historical two-package prototype (commit 0f69b6504 only)



This Windows preview integrates with the user's optional Antigravity Context Viewer (Prism edition) 0.9.5. Codex++ handles a local selection only. The plugin owns its own authorized Google accounts, confirmation dialog, restart, sign-in and verification. No gateway or Codex++ subscription token is involved. It does not import the manager's gateway accounts. Use the plugin's own account manager to add accounts.

### Historical tests

- Use the Windows amd64 release of the plugin at https://github.com/jacywallny/antigravity-context-viewer-prism/releases/tag/v0.9.5. Verify SHA-256 86210f39641976f2b2637a77316df4bd896a3fcce940e89fde768899f39f478d before extracting.
- Run `node tools/agy-native/prepare-companion.cjs <extracted-plugin> <new-staging-directory>`. It verifies the expected plugin entry points and writes a separate plugin copy. It does not install into AGY. Use only a disposable AGY/profile copy and the plugin's isolated install workflow for validation. A separate HOME on Windows does not isolate Credential Manager. Use injected test doubles for credentials and never switch a real account in a simulation.
- Run `node --test tools/agy-native/companion.test.cjs` for offline protocol, safety and catalog checks.
- In the manager select Antigravity, Direct, Native sign-in. An existing provider must be explicitly disconnected and the app restarted before native selection. A single switch action prompts for the target in AGY. The manager waits for a new desktop session with matching verified identity. The old session, a stale response, a cancelled operation or a missing target cannot confirm a switch.
- If the companion is unavailable, use AGY's built-in sign-in. Do not manually edit credentials. If the sign-in cannot be verified after restart, check the account in AGY before continuing. Uninstalling or updating Context Viewer can remove the optional companion.

The mailbox under `~/.gemini/antigravity/codex-plus-native-v1` uses short-lived request files, opaque IDs and masked labels. No login material is exported. The app menu comes from GetUserStatus for the current user only. Gateway subscription discovery uses fetchAvailableModels separately. The 2.40.0 catalog version was verified for the Windows 2.40 client. Different account plans and later versions can have different models.
