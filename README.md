# Browser Tunnel

Browser Tunnel routes supported HTTP, HTTPS, and WebSocket traffic from
command-line tools and other applications through the network stack of Chrome
or Firefox. Browser-routed requests can use the proxy/VPN extension configured
in that browser without setting up a system-wide VPN or a separate upstream
proxy.

It provides an HTTP proxy, a SOCKS5 endpoint, and a PAC (Proxy Auto-Config)
script on the **same local port** (`127.0.0.1:8765` by default).

## How it works

Browser extensions cannot open a local proxy socket. Browser Tunnel bridges
local applications to the selected browser using a browser-specific Manifest
V3 extension and a shared Node.js native messaging host:

```text
Local app (curl, git, npm, pip, VS Code, ...)
        | HTTP proxy or SOCKS5, 127.0.0.1:8765
        v
Native host
  - sniffs each connection and dispatches HTTP or SOCKS5
  - handles HTTP, HTTPS/TLS, WebSocket, and PAC
  - relays requests to the selected extension over native messaging
        |
        v
Chrome or Firefox extension
  - uses that browser's fetch() / WebSocket APIs
  - traffic follows that browser's network configuration and proxy extensions
        |
        v
Native host returns the response to the local app
```

The native host is split into a connection dispatcher, shared relay and
utilities, and protocol handlers under `native-host/protocols/`. The selected
browser extension handles upstream requests; the Node.js host handles local client connections,
TLS termination, protocol framing, and response relaying.

## Supported modes

| Mode | Address | Use |
| --- | --- | --- |
| HTTP proxy | `http://127.0.0.1:8765` | Absolute-form HTTP requests and HTTPS `CONNECT`; also supports WebSocket upgrades |
| SOCKS5 | `127.0.0.1:8765` | SOCKS5 `CONNECT` for HTTP, HTTPS, and WebSocket traffic |
| PAC | `http://127.0.0.1:8765/proxy.pac` | Browser or OS automatic proxy configuration; `/wpad.dat` is also served |

The dispatcher identifies SOCKS5 connections from their initial bytes and
routes other connections to the HTTP handlers. PAC requests are served locally
and do not go through a browser extension. The generated PAC script bypasses
localhost and private IPv4 addresses, then tries SOCKS5, SOCKS, HTTP proxy, and
finally `DIRECT`. **Because `DIRECT` is a fallback, PAC mode can connect
directly if the proxy options fail. So be aware if you use this tool for sensitive tasks which needs VPN.  
It is better use built-in proxy settings of Apps instead of windows and PAC mode.**

HTTPS is not passed through as an opaque `CONNECT` tunnel. The native host
terminates TLS locally with a generated, per-domain certificate, forwards the
decrypted HTTP request through the extension, and returns the response over
the local TLS connection. WebSocket connections are relayed as live sessions.

## Extension controls

The popup supports Persian, English, Spanish, French, German and Simplified
Chinese. Language selection changes only the extension interface, not logs or
program output. The language can also be changed while the host is disconnected.

Open **Advanced** to configure timeouts and concurrent browser fetch starts.
Each setting has a hoverable and keyboard-accessible help button. The default
preset restores the original values; the shorter and longer presets halve or
double each value within the permitted range. Individual values can also be
entered in seconds. Save applies them to new operations; existing requests
retain their original deadlines. Timeouts range from 0.1 to 3600 seconds,
except the browser keep-alive alarm, whose minimum is 30 seconds. The host must
be connected to save advanced settings.

The concurrency limit is 1–64 and defaults to 6. It limits browser fetch starts
until response headers arrive; streaming response bodies do not occupy a slot.
Direct requests and WebSockets are not limited by this setting. The original
limit of six is an application-wide limit in the extension, not a universal
browser fetch limit. Each browser and upstream server may impose its own
per-origin, protocol, connection or rate limits.

The configurable operational timers cover the queue, normal and streaming
response phases, direct requests, relay fallback and delivery grace, WebSocket
handshake and inactivity, client backpressure, cookie capture, host control
replies, reconnection, listener retries, protocol detection, HTTPS keep-alive
and the browser connection-check alarm. Preserving the default preset retains
the previous timeouts, including 45 seconds for normal request phases and
180/180/90 seconds for streaming headers/first chunk/inactivity.

**Monitoring** displays sent and received bytes and queued/active HTTP
requests for both browser-routed and direct routes. Bytes are measured at the local
client sockets, so they include protocol and local TLS overhead, not just
application payload; they also include local WebSocket and PAC traffic.
Counters are in memory and reset when the host restarts. The request list
shows up to 100 live HTTP requests by method, host, phase and age, without
paths, query strings, headers or bodies. WebSocket connections are included
in the byte totals but not the request list.

## Requirements

- Windows (the native-host registration script and registry setup are
  Windows-specific)
- Google Chrome or Firefox 140+
- Node.js and npm for manual setup or development; the automatic release bundles its runtime
- A proxy/VPN extension in the selected browser, if you want requests to use one

## Firefox

Firefox has its own extension, Windows native-host registration script, and
packaging path. Its add-on ID is `browser-tunnel@rashidi.amirmahmoud`, and its
manifest declares required data categories for Firefox's built-in consent
prompt. The XPI is unsigned until Mozilla signs it. Browser-level testing and
installer coverage remain limited; see the [Firefox guide](docs/wiki/Firefox.md).

## Breaking change for previous installations

The Browser Tunnel release uses a new product name and native-messaging host
ID. Remove any previous Chrome Tunnel extension and native-host installation
before installing this release; do not treat it as an in-place upgrade. Use
the old release's uninstaller to remove its registration and, if no longer
needed elsewhere, its local CA. Older manual registrations use the host name
`local.chrometunnel.host` under the Chrome or Mozilla NativeMessagingHosts
registry key. If the old manual installation has no uninstaller, remove its
matching registration:

```powershell
Remove-Item "HKCU:\Software\Google\Chrome\NativeMessagingHosts\local.chrometunnel.host" -Recurse -ErrorAction SilentlyContinue
Remove-Item "HKCU:\Software\Mozilla\NativeMessagingHosts\local.chrometunnel.host" -Recurse -ErrorAction SilentlyContinue
```

Then install the Browser Tunnel
extension and matching native host for the browser you use.

# Setup (Automatic Installer)

This installation path is separate from the manual setup below. It leaves the
manual installer and its `native-host/ca/` location unchanged. The automatic
release includes a self-contained Node.js runtime; users do not need Node.js.

## Install

1. Put the complete release folder in a location writable by your Windows user.
  Keep the folder there while using Browser Tunnel; the extension, host, and CA
  use paths beside the setup executable.
2. Run `BrowserTunnel-Chrome-Setup.exe`. In `chrome://extensions`, enable Developer
  mode and choose **Load unpacked** for the adjacent `extension/` folder. Chrome
  does not allow this unpacked extension to be installed silently.
3. Enter the 32-character extension ID shown by Chrome in the installer.

The installer registers the native host for the current Windows user. Chrome
can have only one registered host with this name; if another installation is
registered, the installer asks before replacing its registration. It does not
remove the other installation's files. Fully restart Chrome so it discovers
the registration. When the extension starts the host, it creates or loads the
CA at `native-host/ca/` beside the setup. The installer verifies the CA and asks
before importing its certificate into the current user's Trusted Root store.
The CA private key is not imported.

After the host is registered, setup creates
`BrowserTunnel-Chrome-Uninstall.cmd` beside it.
To uninstall, first remove the unpacked extension from `chrome://extensions`,
then double-click the script and confirm the extension has been removed. It
launches the existing setup EXE, which must remain in the folder. The uninstaller
then unregisters this installation and stops only its own host process. It asks
whether to remove this CA certificate from the current user's trust store; it
does not stop Chrome or unrelated Node.js processes. It does not delete files, CA files/private key, or logs. After the uninstaller closes,
manually delete the release folder if desired. Logs remain at
`%LOCALAPPDATA%\BrowserTunnel\logs`.

## Update

Automatic upgrades are not supported. Remove the old extension from Chrome
first, then run the old uninstaller and manually delete the old release folder
after it closes. Install the new release afterwards. If you remove the old CA
certificate/files, clients configured with a custom CA bundle must be updated
to trust the new CA. This automatic installer does not migrate older AppData-
based installations.

## Unsigned executable

The generated installer is not code-signed. Windows may show SmartScreen or
another security warning; only proceed when the EXE came from a source you
trust. Depending on Windows version, reputation, or organization policy, the
**Run anyway** option may be unavailable. This installer cannot override that
policy or make an unsigned executable appear signed.

The manual installation path remains available separately, including its
existing CA files and PowerShell registration script.

# Setup(Manually)

## 1. Load the Chrome extension

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select this repository's `extension/chrome/` folder.
3. Copy the extension ID shown on the extension card.

## 2. Install and register the native host

From the repository root, install the native-host dependency:

```powershell
npm install
```

Then register the native messaging host with the extension ID from step 1:

```powershell
cd native-host
powershell -ExecutionPolicy Bypass -File .\install-chrome.ps1 -ExtensionId "<your-extension-id>"
```

The installer fills in the native messaging manifest and registers it under
the current user's Chrome registry key. Fully restart Chrome so it discovers
the native host and starts it. The script creates or refreshes
`local.browsertunnel.chrome.host.json` from its checked-in template.

If PowerShell blocks the installer, you can allow locally-created scripts for
your current user:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

## 3. Trust the local CA for HTTPS

The native host creates its local CA on startup. After Chrome has started the
host, import `native-host/ca/ca-cert.pem` into the Windows **Current User** →
**Trusted Root Certification Authorities** store (open `certmgr.msc` → right
click **Certificates** → **All Tasks** → **Import**).

Clients must trust this CA to complete HTTPS connections through the proxy.
Configure the individual tools below to use the CA where needed. Installing a
root CA means applications using that trust store will trust certificates
signed by it; Browser Tunnel uses it for certificates on proxied HTTPS
connections, which the native host decrypts before relaying through the
selected browser.
Keep `native-host/ca/ca-key.pem` private. Removing the project does not remove
the certificate from the Windows trust store; see [Uninstall](#uninstall).

## 4. Configure clients

The proxy listens only on the loopback interface. Examples for PowerShell:

```powershell
# npm
npm config set proxy http://127.0.0.1:8765
npm config set https-proxy http://127.0.0.1:8765
npm config set cafile "C:\path\to\Browser-Tunnel\native-host\ca\ca-cert.pem"

# git
git config --global http.proxy http://127.0.0.1:8765
git config --global https.proxy http://127.0.0.1:8765
git config --global http.sslCAInfo "C:\path\to\Browser-Tunnel\native-host\ca\ca-cert.pem"

# pip (current PowerShell session)
$env:HTTP_PROXY = "http://127.0.0.1:8765"
$env:HTTPS_PROXY = "http://127.0.0.1:8765"
$env:REQUESTS_CA_BUNDLE = "C:\path\to\Browser-Tunnel\native-host\ca\ca-cert.pem"

# curl using SOCKS5, proxy-side DNS, and the local CA for HTTPS
curl --socks5-hostname 127.0.0.1:8765 `
  --cacert "C:\path\to\Browser-Tunnel\native-host\ca\ca-cert.pem" `
  https://example.com
```

For a browser or Windows automatic proxy setup, set the PAC script address to:

```text
http://127.0.0.1:8765/proxy.pac
```

Example VS Code user `settings.json`:

```json
{
  "http.proxy": "http://127.0.0.1:8765",
  "http.proxySupport": "on"
}
```

Some VS Code extensions and applications ignore these settings or use their
own networking process. Prefer configuring the local CA in the client; setting
`http.proxyStrictSSL` to `false` disables TLS certificate verification and
should only be used if you understand that trade-off.

## Limitations

- Only HTTP, HTTPS, and WebSocket application traffic is supported. SOCKS5
  provides a connection method for these protocols; it does **not** make
  arbitrary TCP or UDP traffic work. SSH-based Git remotes, games, and VoIP
  are not supported.
- HTTPS requires trusting the local CA in each client that does not use the
  Windows user trust store. Browser Tunnel decrypts HTTPS locally to relay
  requests through the selected browser.
- The selected browser must remain open with the extension enabled. It launches
  the native host through native messaging.
- Requests take additional hops (client → native host → extension → browser
  network stack), adding latency compared with a direct proxy.
- Browser-routed WebSocket handshakes forward client headers, including
  Authorization, Cookie, and Origin, using temporary URL-scoped rules.
  Browser-managed handshake headers are generated by the browser. Chrome uses
  an offscreen document because its service worker does not apply those rules
  to WebSocket handshakes; reload the extension after updating its permissions.
- Browsers do not expose the upstream HTTP status through the WebSocket API
  when a handshake fails. A browser-route 502 does not prove that the upstream
  returned HTTP 502 (or any particular status).
- Applications and VS Code extensions that bypass their configured proxy
  will not be routed through Browser Tunnel.
- PAC mode includes a `DIRECT` fallback; it is not a fail-closed routing
  policy.

## Troubleshooting

Open the extension popup and use the log buttons, or open the folder
`%LOCALAPPDATA%\BrowserTunnel\logs` directly. The native host writes failed
requests to `requests-failed.log` in that folder. The log includes failed HTTP
statuses as well as relay, TLS, and extension errors; successful requests are
not logged. Startup and dispatcher errors are written to `host-error.log`.
Check these files if a request fails, and redact URLs or other sensitive
information before sharing logs.

## Popup settings

- **Listen on 127.0.0.1 (proxy switch):** turn off to stop the local proxy port.
  Clients cannot connect while it is off.
- **Port:** choose a port from 1024 to 65535. The popup lists ports already in
  use and checks the port before saving; a busy port is refused. After changing
  the port, update the proxy address in browsers and in npm, git, and pip.
- **Route through Chrome:** in the Chrome extension, requests use Chrome's
  network stack and its proxy or VPN extensions. Firefox's matching setting
  uses Firefox's network stack and its extensions.
- **Direct from Windows:** the native host connects to the target itself. Chrome
  proxy extensions and Chrome's cookie jar are bypassed; the client's own Cookie
  headers are passed through. Redirects are returned to the client unchanged.
  Node.js uses its bundled CA list, so a CA installed only in the Windows store
  (for example, a corporate CA) may not be trusted for HTTPS or WSS in this mode.


## Tests

Run the test suites from the repository root:

```sh
npm test                 # unit, integration, and regression tests
npm run test:core        # unit and integration tests
npm run test:regressions # regression tests
npm run test:syntax      # JavaScript syntax check
```

GitHub Actions runs syntax, core, and regression tests on Windows and Ubuntu
with Node.js 22 and 24.

## Documentation

- [Project wiki](docs/wiki/Home.md): development, architecture, and forking guides.
- [Contributing](CONTRIBUTING.md): bug reports and pull requests.
- [Security policy](SECURITY.md): how to report a vulnerability privately.

## Project structure

```text
extension/
  chrome/                    Chrome extension
  firefox/                   Firefox extension
native-host/
  host.js                    Native messaging host startup
  core/                      Connection dispatch, relay, CORS, headers, sniffing
  protocols/
    http/                    HTTP proxy requests
    https/                   CONNECT, TLS termination, decrypted HTTP
    socks5/                  SOCKS5 handshake, parsing, and tunneling
    ws/                      WebSocket handshake and frame relay
    pac/                     PAC and WPAD script generation
  chunking.js                Chunked native-messaging support
  failure-logger.js          Failed-request logging
packaging/
  chrome/                    Chrome installer and build
  firefox/                   Firefox installer and build
tests/
  unit/                      Focused protocol and utility tests
  integration/               Local proxy and protocol integration tests
  regressions/               Regression cases
```

# Uninstall

1. Remove Browser Tunnel from `chrome://extensions` or `about:addons`.
2. Remove the native messaging registration:

   ```powershell
   Remove-Item "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.rashidi.browsertunnel" -Recurse -ErrorAction SilentlyContinue
   Remove-Item "HKCU:\Software\Mozilla\NativeMessagingHosts\com.rashidi.browsertunnel" -Recurse -ErrorAction SilentlyContinue
   ```

3. In `certmgr.msc`, delete **Browser Tunnel Local CA** from the Current User
   **Trusted Root Certification Authorities** store.
4. Remove the proxy and CA settings you added to npm, Git, pip, VS Code, or
   other clients. For the examples above:

   ```powershell
   npm config delete proxy
   npm config delete https-proxy
   npm config delete cafile

   git config --global --unset http.proxy
   git config --global --unset https.proxy
   git config --global --unset http.sslCAInfo

   Remove-Item Env:\HTTP_PROXY -ErrorAction SilentlyContinue
   Remove-Item Env:\HTTPS_PROXY -ErrorAction SilentlyContinue
   Remove-Item Env:\REQUESTS_CA_BUNDLE -ErrorAction SilentlyContinue
   ```

   If you made the environment variables permanent with `setx`, remove them
   from the user environment:

   ```powershell
   [Environment]::SetEnvironmentVariable("HTTP_PROXY", $null, "User")
   [Environment]::SetEnvironmentVariable("HTTPS_PROXY", $null, "User")
   [Environment]::SetEnvironmentVariable("REQUESTS_CA_BUNDLE", $null, "User")
   ```

5. Remove the corresponding entries from VS Code `settings.json`.
6. If the native host is still running, identify the process listening on
   port `8765` and stop that process:

   ```powershell
   netstat -ano | findstr :8765
   taskkill /PID <process-id> /F
   ```

   Only stop the process identified as the native host; do not terminate
   unrelated processes that may be using the port.
7. Delete the project directory. It contains the CA private key in
   `native-host/ca/`.
