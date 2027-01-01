# Automatic Installer Development

This folder contains the Windows automatic-installer implementation. End-user
installation, uninstall, and update instructions belong in the repository-root
`README.md`; this document covers development and release builds only.

## Prerequisites

- Windows PowerShell 5.1 or later.
- Node.js 26.x with Single Executable Application (`--build-sea`) support.
- npm and the native-host dependency installed.

From the repository root, install the locked dependency and build the release:

```powershell
npm ci --prefix native-host --ignore-scripts --no-audit --no-fund
.\packaging\chrome\build.ps1
```

The build output is `packaging/release/BrowserTunnel-Chrome/`. It contains
`BrowserTunnel-Chrome-Setup.exe` and the unpacked `extension/` directory. The
generated release directory is ignored by Git.

## Build behavior

`build.ps1` gathers native-host files and dependencies as Node SEA assets, while
excluding generated CA files, logs, and the manual native-host manifest. It
includes extension assets in the executable and copies the extension beside it
for Chrome's unpacked-extension workflow. It builds the SEA with the local Node
runtime, then refreshes the extension directory in the release output.

The setup executable serves three roles:

- Default invocation runs the interactive installer.
- Chrome's Native Messaging invocation passes an extension-origin argument;
  the executable dispatches to the extracted `native-host/host.js`.
- `--uninstall` unregisters this installation and stops its exact-path host
  process. It deliberately leaves files for the user to delete manually.

After successful host registration, setup generates the small
`BrowserTunnel-Chrome-Uninstall.cmd` launcher beside itself. The launcher calls the
existing setup executable with `--uninstall`; a second runtime or application
binary is not generated. The uninstaller first instructs the user to remove the
Chrome extension, then unregisters the host and stops its process. Files remain
for manual deletion after the uninstaller closes.

## Validation

Run the packaged smoke test after building:

```powershell
.\packaging\release\BrowserTunnel-Chrome\BrowserTunnel-Chrome-Setup.exe --self-test
```

It stages an isolated copy under the temporary directory and exercises the
Native Messaging ping/pong path, CA generation, exact-path process termination,
and verifies that the self-test leaves installed files intact for manual
cleanup. It does not modify the real Chrome registry or Windows trust store.

Run the source test suite from the repository root:

```powershell
npm test
```

A real release still needs manual verification with Chrome: extension loading,
Native Host registry discovery after a full Chrome restart, CA trust import, and
the uninstall flow. The generated executable is unsigned unless a separate
code-signing step is performed; signing credentials are not part of this build.
