# Patch engine experiments

Production remains on the original engine. The two new engines run in an isolated fixture and do not require Steam authentication. An interrupted session stays pinned to its recorded engine and plan. Downloaded and recovered data must pass the existing manifest checks before writing. No final Verify pass is added.

- Legacy: sequential operations from 2aac36c.
- Window: Node.js, four in-flight reads, up to 128 operations, writes merged up to 16 MiB.
- Native: a Windows Rust process; same window and merge sizes, synchronous positional I/O. Node controls checkpoint publication and supplies replacement bytes. A JSON plan and status messages do not contain Steam credentials. No native engine is selectable in the public launcher yet.

Build with Rust MSVC Cargo and Visual Studio Build Tools: `cargo build --locked --release --manifest-path native/Cargo.toml`.

Set `ARK_NATIVE_TEST_EXE` to the compiled executable path and run `node --test test-patch-window.js`. The randomized tests run both experimental engines with the same expected file bytes.

With no update or other disk-heavy work running, use `node bench-patch.js 4096 3 native/target/release/ark-patch-worker.exe`. The offline fixture lives in the Windows temporary directory, is recreated between runs, and never looks for installed games. Each result includes engine, wall time, throughput, and separately labeled Node-process statistics. Native child CPU and RSS are not included. Run larger inputs only with sufficient free space; the script requires 16 GiB headroom after fixture allocation. Benchmarks verify every output outside the timed interval.

Not yet validated for production: sustained comparisons on this NVMe, physical power-loss testing, native mid-write termination, a minimal-space multi-file case, and safe selection and packaging of a winner. Keep the current launcher until these gates are met.
