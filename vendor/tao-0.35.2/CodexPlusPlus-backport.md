# Tao 0.35.2 Windows taskbar fix

This directory contains the Apache-2.0 licensed `tao` 0.35.2 crate from crates.io.
The original crate archive has SHA-256 `a33f7f9e486ade65fcf1e45c440f9236c904f5c1002cdc7fc6ae582777345ce4`.

In `src/platform_impl/windows/event_loop.rs`, the `TaskbarCreated` handler copies
`skip_taskbar` before making the Windows taskbar call, so the window-state guard
has already dropped if the call dispatches another window message.
This is the backport of https://github.com/tauri-apps/tao/pull/1264 using the
0.35.2 `subclass_input` binding. Tauri's 2.11.1 runtime depends on Tao 0.35.x.
Remove the workspace Cargo patch and this directory when the runtime uses a Tao
release that includes the fix, which first shipped in Tao 0.36.0.
