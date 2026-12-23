# ARK In-Place Patcher for Windows

Unofficial Windows CLI for updating an installed Steam copy of **ARK: Survival Ascended** without staging a second copy of the game. This is a fork of [Swintec's Steam In-Place Patcher](https://github.com/Swintec/steam-inplace-patcher). See the [upstream README](UPSTREAM.md) for background; its login and executable instructions refer to the upstream project, not this edition.

## Before you use it

- Install **64-bit Node.js 24 LTS** on Windows and use a Steam account that owns the game.
- Keep Steam and ARK closed while applying the update. Do not play, move the library, or run another updater until the tool finishes.
- It writes directly into the installation. It backs up local saves and Steam's app manifest, **not** the full game. An interrupted update may need Internet access to restart, or Steam repair if it cannot finish.
- The normal CLI uses the stable engine. The experimental Node.js and Rust engines are benchmark-only in this edition; the tests did not show a repeatable speed gain.

## Use from PowerShell

Download this branch as a ZIP from GitHub and extract it, or clone the repository. Open PowerShell in the extracted folder:

```powershell
npm.cmd ci --ignore-scripts
$env:ARK_PATCH_STATE = "$env:LOCALAPPDATA\ARK-Patcher-State"
node patcher.js check 2399830
```

If another drive has more space, set the state directory to an existing drive, for example `D:\ARK-Patcher-State`. The check estimates temporary space from available local Steam manifests. Missing cached manifests can prevent an estimate; it does not guarantee space or change the game.

When ready, close Steam and ARK completely:

```powershell
node patcher.js apply 2399830
```

Open the private loopback URL printed in the terminal and scan its QR with the official Steam mobile app. Never share the QR, codes or tokens. Wait for **Update complete. You can start Steam now.** before opening Steam. If the process fails, keep its state directory and see [recovery instructions](HARDENED.md#recovery).

The tool checks chunks before writing but does not do a final full-file verification pass. Use Steam's official file integrity check if the game reports damaged files.

## Tests and benchmarks

Run `npm.cmd test` for the offline suite. See [performance experiments](PATCH-PERFORMANCE.md) for the Rust build and the isolated benchmark.

Not affiliated with Valve or Studio Wildcard.
