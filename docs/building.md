# Building LucyN

## Prerequisites

| Need | Notes |
|---|---|
| C++17 compiler | gcc 12+, clang 14+, MSVC 2022. The `lucyn` binary itself is compiled as **C++20** (CEF 156 headers require it); the static modules stay on C++17 |
| CMake ≥ 3.16 | developed against 3.31 |
| C and C enabled at configure | CMake probes C flags when CEF's own `cef_variables.cmake` is included |
| **CEF binary distribution** | unpacked at `third_party/cef/` — Chromium supplies HTTP, TLS, JS and rendering. ~1.5 GB unpacked, not in git |
| python3 | reads the CEF build index (scripts) and runs the loopback test servers |
| Node ≥ 18 | only for the `client/` package |

No libcurl, no libgumbo, no QuickJS, no SDL — nothing that opens a window is required to build.
Runs headless by default; `lucyn --listen` opens a plain X11 viewer window when you want to
watch and click through a page yourself (X11 + libx11-dev are then needed at runtime, not to
build).

## 1. Get CEF

```bash
./scripts/install.sh        # detects your OS/arch, asks, downloads + unpacks into third_party/cef/
```

Already have a distro there? Skip this. Want to check for a newer one without touching anything:

```bash
./scripts/update_cef.sh --check
```

See [install.sh](../scripts/install.sh) / [update_cef.sh](../scripts/update_cef.sh) for
`--platform`, `--version`, `--yes` and `--check`. The build looks **only** at `third_party/cef/` —
`cmake/FindCEF.cmake` does not search `/usr` and takes no `-D` path.

## 2. Configure and build

```bash
cmake -S . -B build
cmake --build build -j
```

Everything lands in `build/bin/`, where the CEF runtime files (`libcef.so`, `icudtl.dat`, `*.pak`,
`locales/`) are copied into `build/bin/cef/`, so `build/bin/` is self-contained and portable as a
folder.

The copy is **not** a one-off at configure time: `lucyn_cef_copy_runtime()` generates
`build/lucyn-cef-runtime-copy.cmake` and the `lucyn_cef_runtime` build target re-runs it on every
build. `lucyn`, `lucyn-cef-smoke` and `test_cef_host` depend on that target, so `cmake --build build`
(and even `cmake --build build --target lucyn`) always refreshes the runtime — a `build/` directory
whose CMake cache predates a change here cannot leave `build/bin/cef/` stale or empty. Files that
are already current are skipped, so the extra step costs almost nothing.

## 3. Test

```bash
ctest --test-dir build --output-on-failure
```

Nine suites: `core, search, security, moonbug, deobfuscate, server, cef_host, controller,
cli_download`. `cli_download` copies the real `lucyn` binary into a temp directory and drives it
against a loopback server, so it also proves the binary still runs when moved.

## CMake options

| Option | Default | Effect |
|---|---|---|
| `LUCYN_WITH_CEF` | ON | Find/link CEF. **OFF** builds a binary that still speaks the JSON protocol but answers every engine command with `built without CEF` |
| `LUCYN_MODULE_CEF_HOST` | ON | the CEF host module (no-op unless `LUCYN_WITH_CEF`) |
| `LUCYN_MODULE_CONTROLLER` | ON | JSON command loop + the `lucyn` binary (needs core, net, security, server) |
| `LUCYN_MODULE_CORE` | ON | `nothing-data` paths — everything the engine stores lives there |
| `LUCYN_MODULE_NET` | ON | Moonbug, the capture wiretap (self-contained) |
| `LUCYN_MODULE_SECURITY` | ON | NULLBYTE (HMAC-SHA256 seals) |
| `LUCYN_MODULE_SERVER` | ON | TinyElysia on vendored Mongoose + the capture dashboard |
| `LUCYN_MODULE_SEARCH` | ON | search provider registry |
| `LUCYN_MODULE_LOGGER` | ON | engine diagnostics logging |
| `LUCYN_BUILD_TESTS` | ON | build the test executables and register them with CTest |
| `LUCYN_BUILD_TOOLS` | ON | build the small CLI tools (`lucyn-search`, `lucyn-cef-smoke`, …) |

`modules/adblock` is wired unconditionally (its filter rules are copied to
`build/bin/adblock-filters/`).

```bash
# a smaller build, no CEF, tests off
cmake -S . -B build-min -DLUCYN_WITH_CEF=OFF -DLUCYN_BUILD_TESTS=OFF
```

## One module at a time

Every module still configures on its own and pulls in the siblings it needs:

```bash
cmake -S modules/net -B build-net && cmake --build build-net -j && ctest --test-dir build-net
cmake -S modules/security -B build-security && cmake --build build-security -j
```

The root only wires modules; each `modules/<name>/CMakeLists.txt` works standalone and exports the
alias `lucyn::<name>`.

## Scripts

| Script | What it does |
|---|---|
| `scripts/install.sh` | detect OS/arch → confirm or pick a platform → download the CEF *standard* distro from `https://cef-builds.spotifycdn.com/` → sha1-verify → unpack into `third_party/cef/` → print the installed version. The archive is downloaded **into `third_party/` and unpacked in place** — `/tmp` is never used, so a small tmpfs is fine, and nothing is left loose in the directory you ran it from |
| `scripts/update_cef.sh` | read the installed version from `third_party/cef/include/cef_version.h`, fetch the newest stable build for your platform, compare, and install it when newer (`--check` never downloads) |

Both print what they found, what is installed and what they did.

## Troubleshooting

**`lucyn: the Chromium runtime next to this binary is incomplete:`** — `initCef()` found the CEF
folder beside the binary but one or more of **`libcef.so` (`.dll` on Windows), `icudtl.dat`,
`resources.pak` and `locales/`** is missing, so it refused to start instead of letting Chromium
abort inside ICU. The message names the folder and the missing files. Fix it by rebuilding:

```bash
cmake --build build          # the lucyn_cef_runtime target re-copies the runtime
```

If that does not help, the distro itself is incomplete — `./scripts/install.sh`, then
`cmake -S . -B build` and rebuild. This guard covers the old ICU crash: it fires for a hand-edited
`cef/` folder, an interrupted copy and a build directory configured before the copy step existed.

**`Invalid file descriptor to ICU data`** — this is the crash the check above now prevents, so
seeing it means the runtime files are wrong in a way the check cannot see (e.g. a corrupt or
partially downloaded `icudtl.dat`). CEF needs `icudtl.dat` next to the loaded `libcef.so`; the
runtime lives in **`build/bin/cef/`** (one subfolder beside the binaries, found through the
`$ORIGIN/cef` rpath) — never move a binary away from that folder. Re-run `./scripts/install.sh`,
then `cmake -S . -B build` and rebuild, so `lucyn_cef_copy_runtime()` puts a clean set back.
`initCef()` also embeds the distro's absolute `Resources/` path for a relocated binary, so re-run
CMake after moving `third_party/cef/`.

**`stack smashing detected` at startup** — the `libcef` next to the binary is from a *different*
CEF build than the one this binary was compiled with. `initCef()` now detects that mismatch and
tells you instead of crashing: re-run `./scripts/install.sh`, then rebuild. Copy `lucyn` together
with the whole `cef/` subfolder, never a lone `libcef.so`.

**`CEF binary distribution not found at: ...`** — `third_party/cef/` is missing or incomplete;
run `./scripts/install.sh`.

**`build/bin/cef/` is empty or half-filled** — usually a build directory whose CMake cache
predates `lucyn_cef_copy_runtime()`. A plain `cmake --build build` repopulates it (the
`lucyn_cef_runtime` target runs on every build, no reconfigure needed). To force it from scratch:
`rm -rf build/bin/cef && cmake -S . -B build && cmake --build build`. Never copy a lone
`icudtl.dat`/`libcef.so` there by hand — startup checks the whole set and rejects a partial folder.

**C++20 errors from CEF headers** — the `lucyn` target sets `CXX_STANDARD 20` itself; a custom
build overriding that globally to C++17 will fail.

**A stale binary in `build/bin/`** — CMake never deletes outputs when you remove a target. If a
tool disappears from the build, delete its old binary from `build/bin/` (or start a fresh build
directory).
