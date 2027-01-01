# Browser Tunnel for Firefox

The Firefox extension requires Firefox 140 or newer and is in
`extension/firefox/`. Its native host and protocol
handlers are shared with Chrome. A local Firefox test verified WebSocket header
forwarding over HTTP/2, and a user reported a successful connection after that
fix. The installer, full protocol and cookie coverage, and interaction with
proxy/VPN extensions have not been comprehensively tested in a real browser.

## Build

On Windows, install the host dependency and build the Firefox XPI and installer:

```powershell
npm ci --prefix native-host --ignore-scripts --no-audit --no-fund
.\packaging\firefox\build.ps1
```

Node.js 26 with `--build-sea` support is required. The output is
`packaging/release/BrowserTunnel-Firefox/`, containing
`BrowserTunnel-Firefox.xpi` and `BrowserTunnel-Firefox-Setup.exe`.
The XPI is not signed by Mozilla; standard Firefox can load it temporarily
through `about:debugging#/runtime/this-firefox`. The EXE is also unsigned and
Windows may display security warnings.

The default add-on ID is `browser-tunnel@rashidi.amirmahmoud`. The developer
chooses the Manifest V3 ID; Mozilla checks its uniqueness during submission.
An email-shaped ID is an identifier, not necessarily a real email address.
Use the same ID for the XPI and host registration. For a different ID:

```powershell
.\packaging\firefox\build.ps1 -AddonId "your-addon-id@example.org"
```

The generated installer contains the same ID as the generated XPI. Keep the two
files from the same build together.

## Native host setup

The Browser Tunnel installer registers the native host separately from the extension.
Keep the Firefox and Chrome automatic installations in separate folders. Before
installing this renamed release, remove any previous Chrome Tunnel Firefox
extension and native-host registration using the previous release's uninstaller.
It asks before replacing another Firefox registration and before trusting its
generated CA. It creates `BrowserTunnel-Firefox-Uninstall.cmd`, which removes
only the matching Firefox registration and leaves installed files and logs for
manual deletion. CA removal requires confirmation. These operations have not
yet been verified against a real Firefox installation.

Alternatively, with Node.js and the host dependency installed, register the
repository's native host manually:

```powershell
.\native-host\install-firefox.ps1
```

For a custom ID, use the same value as in the XPI:

```powershell
.\native-host\install-firefox.ps1 -AddonId "your-addon-id@example.org"
```

The script generates `native-host/local.browsertunnel.firefox.host.json` from
the checked-in template and writes the current user's
`Software\Mozilla\NativeMessagingHosts\com.rashidi.browsertunnel` registry
entry. It refuses to replace another installation's registration. To remove
only this registration, run `.\native-host\install-firefox.ps1 -Uninstall`.

Restart Firefox after registration. The extension's
`browser_specific_settings.gecko.id` must match the host manifest's
`allowed_extensions`. Chrome uses its own registration and manifest; install
the matching Chrome host separately with `native-host/install-chrome.ps1`.

## Security and limitations

For HTTPS, the local host terminates the client-side TLS connection using its
own CA, and the browser opens a new connection to the destination. Trusting
the CA affects the chosen trust store and must be an informed choice. The
proxy binds to loopback but does not authenticate all local programs. Failed
request logs may contain sensitive URLs.

The local host and extension exchange requests and responses through Native
Messaging. The project does not send requests, responses, or logs to a separate
developer-operated server, and does not automatically upload the local logs.
Traffic still reaches the requested destination and may pass through redirects
or a user-selected proxy/VPN. The relay is not byte-for-byte transparent:
connection-specific headers can be removed or regenerated, Firefox constructs
its own WebSocket handshake, and browser-routed fetch may follow redirects.

The shared host supports HTTP, HTTPS, SOCKS5 for supported HTTP-family
traffic, WebSocket, PAC, and Direct mode. These modes have not all been verified
end to end with Firefox. PAC can fall back to `DIRECT`; Direct bypasses the
browser. Browser proxy/VPN extension compatibility is not guaranteed.
Browser-routed WebSocket handshakes use Firefox's blocking webRequest API to
forward client headers such as Authorization, Cookie, and Origin. Changes are
restricted to the extension background page and the exact pending URL;
browser-managed handshake headers are excluded. Reload the extension and
approve the updated permission after installing an update. The browser
WebSocket API does not expose the upstream HTTP status when a handshake fails.
Concurrent Chrome and Firefox hosts compete for the default port 8765 and
must not be assumed to share a host safely. On Windows, host startup currently
attempts to terminate a `node.exe` process holding its initial port, even if it
belongs to another application. Do not start it while an unrelated Node
process uses that port.

The Firefox manifest declares authentication information and website content
as required data categories. Firefox 140 and later provides the built-in
consent experience for these declarations. Relayed request and response bodies
can contain other sensitive information depending on the local application.
Before submission, confirm the classification of generic relay traffic and
local logs with Mozilla, as well as the chosen ID and its treatment of plain
HTTP and WS traffic. No AMO or Unlisted package has been signed or approved.
