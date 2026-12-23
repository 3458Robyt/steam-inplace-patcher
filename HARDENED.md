# ARK in-place patcher — local hardened edition

Based on Swintec/steam-inplace-patcher at 439986247c3f7c89ec3f74922bc728c162c89224.
The reviewed entry point is patcher.js (CLI only). Do not use the upstream executable or patcher-ark.js.

## Validate from source
Use Node.js 24 LTS, then run:

    npm ci --ignore-scripts
    npm audit
    node --test test-*.js
    node patcher.js plan 2399830

The offline plan reads local Steam manifests and is an estimate, not a CDN or authentication test.

## Apply on this PC
1. Finish or pause other Steam downloads. Exit ARK and Steam manually; keep both closed during the entire job.
2. In PowerShell, set the temporary location to D:, then start the ARK-only command:

    $env:ARK_PATCH_STATE = 'D:\ARK-Patcher-State'
    node patcher.js apply 2399830

3. Open the private 127.0.0.1 URL shown in your terminal, then scan the QR with the official Steam app. The page closes after sign-in or timeout. Never send a QR, code, or token to anyone.
4. Wait for “Update complete” before starting Steam. Backup and staging-quarantine paths are local. Keep them until the game launches and saves are confirmed.

The client reuses authorized depot lookups in memory for each Steam session; it does not enable library disk caching. CDN speed depends on the route and is separate from patching. Downloaded and relocated chunks are checked before writes, and completed writes are flushed. There is no full post-patch reread: corruption in untouched data or on disk after writing is not detected by this path. Use the official Steam integrity check if the game reports damaged files.

## Recovery
The backup under the chosen state path contains ShooterGame/Saved and the original appmanifest.
It does not include full game content. An interrupted patch can resume the same target from its
checkpoint and recover invalid chunks from Steam. Do not remove checkpoints or start Steam
during an incomplete patch. A hard crash can leave ark-patcher.lock in the game library;
confirm no patcher is running before removing it. Do not restore only the old appmanifest
over partly patched files and assume the game is restored. In the worst case use official Steam
repair/reinstallation and recover the backed-up saves. The tool has no full rollback.

Steam staging for this app is parked on the original staging volume (not copied across disks).
Only app-scoped staging is moved; other apps and shared depot entries are left alone.
Run node patcher.js check 2399830 with ARK_PATCH_STATE configured to check both volumes without modifying ARK.
