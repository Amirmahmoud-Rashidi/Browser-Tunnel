const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { X509Certificate } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const sea = require("node:sea");
const readline = require("node:readline/promises");

const HOST_NAME = "com.rashidi.browsertunnel";
const REGISTRY_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const appDir = path.dirname(process.execPath);
const setupPath = path.join(appDir, "BrowserTunnel-Firefox-Setup.exe");
const UNINSTALL_LAUNCHER = "BrowserTunnel-Firefox-Uninstall.cmd";
const hostDir = path.join(appDir, "native-host");
const manifestPath = path.join(hostDir, "local.browsertunnel.firefox.host.json");
const caDir = path.join(hostDir, "ca");
const caPath = path.join(caDir, "ca-cert.pem");

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${command} failed`).trim());
  return result.stdout;
}

function powerShellArgs(script) {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

function runPowerShell(script) {
  return run("powershell.exe", powerShellArgs(script));
}

function payloadKeys(prefix) {
  return sea.getAssetKeys().filter((key) => key.startsWith(prefix));
}

function assetPath(root, relative) {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...relative.split("/"));
  if (!target.toLowerCase().startsWith(`${resolvedRoot}${path.sep}`.toLowerCase())) {
    throw new Error(`Unsafe asset path: ${relative}`);
  }
  return target;
}

function installPayload(root) {
  for (const key of payloadKeys("payload/native-host/")) {
    const target = assetPath(root, key.slice("payload/".length));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, new Uint8Array(sea.getAsset(key)));
  }
}

function createUninstallLauncher(root) {
  const launcher = '@echo off\r\nstart "" "%~dp0BrowserTunnel-Firefox-Setup.exe" --uninstall\r\n';
  fs.writeFileSync(path.join(root, UNINSTALL_LAUNCHER), launcher, "ascii");
}

function registerHost(extensionId) {
  const manifest = {
    name: HOST_NAME,
    description: "Browser Tunnel native messaging host",
    path: setupPath,
    type: "stdio",
    allowed_extensions: [extensionId],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  run("reg.exe", ["add", REGISTRY_KEY, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
}

function registeredManifest() {
  return runPowerShell(`$ErrorActionPreference = 'Stop'
$key = 'HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}'
if (Test-Path -LiteralPath $key) {
  $value = (Get-Item -LiteralPath $key).GetValue('')
  if ($value) { [Console]::Write($value) }
}`).trim();
}

function unregisterHost() {
  const key = `HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const output = runPowerShell(`$ErrorActionPreference = 'Stop'
$key = ${quote(key)}
if (Test-Path -LiteralPath $key) {
  $actual = (Get-Item -LiteralPath $key).GetValue('')
  if (-not $actual -or [System.IO.Path]::GetFullPath($actual) -ine ${quote(path.resolve(manifestPath))}) {
    throw 'The Firefox native-host registration belongs to another installation.'
  }
  Remove-Item -LiteralPath $key -Force
  Write-Output 'Native host registration removed.'
}`);
  if (output.trim()) console.log(output.trim());
}

function stopHostProcesses(executable = setupPath) {
  const expected = executable.replaceAll("'", "''");
  runPowerShell(`$ErrorActionPreference = 'Stop'
$expected = '${expected}'
$name = [System.IO.Path]::GetFileNameWithoutExtension($expected)
foreach ($process in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
  if ($process.Id -eq ${process.pid}) { continue }
  try { $actual = $process.Path } catch { throw "Cannot inspect process $($process.Id): $($_.Exception.Message)" }
  if (-not $actual) { throw "Cannot inspect process $($process.Id). Close it and retry." }
  if ([System.IO.Path]::GetFullPath($actual) -ieq [System.IO.Path]::GetFullPath($expected)) {
    Stop-Process -Id $process.Id -Force -ErrorAction Stop
    try { Wait-Process -Id $process.Id -Timeout 15 -ErrorAction Stop } catch {
      if (Get-Process -Id $process.Id -ErrorAction SilentlyContinue) { throw }
    }
  }
}`);
}

function readCa(certificatePath) {
  const certificate = new X509Certificate(fs.readFileSync(certificatePath, "utf8"));
  if (!certificate.ca || !certificate.subject.includes("Browser Tunnel Local CA")) {
    throw new Error("The certificate does not look like the Browser Tunnel local CA.");
  }
  return certificate;
}

function certificateIsTrusted(thumbprint) {
  return spawnSync("certutil.exe", ["-user", "-store", "Root", thumbprint], {
    encoding: "utf8", windowsHide: true,
  }).status === 0;
}

function importCa(certificate) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "browser-tunnel-cert-"));
  const derPath = path.join(temporary, "ca.cer");
  try {
    fs.writeFileSync(derPath, certificate.raw);
    run("certutil.exe", ["-user", "-addstore", "Root", derPath]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  if (!certificateIsTrusted(certificate.fingerprint.replaceAll(":", ""))) {
    throw new Error("Windows did not confirm the CA import.");
  }
}

async function askYes(rl, question) {
  return /^(y|yes)$/i.test((await rl.question(question)).trim());
}

async function uninstall() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`Uninstalling Browser Tunnel from: ${appDir}`);
    console.log("First remove the Browser Tunnel extension from Firefox.");
    await rl.question("After the extension is removed, press Enter to continue uninstalling: ");
    const removeTrustedCa = await askYes(rl, "Remove this CA certificate from the current user's Windows trust store? [y/N]: ");
    let certificate;
    if (removeTrustedCa && fs.existsSync(caPath)) certificate = readCa(caPath);
    unregisterHost();
    stopHostProcesses();
    if (certificate) {
      const thumbprint = certificate.fingerprint.replaceAll(":", "");
      if (certificateIsTrusted(thumbprint)) {
        run("certutil.exe", ["-user", "-delstore", "Root", thumbprint]);
        if (certificateIsTrusted(thumbprint)) throw new Error("Windows still reports the CA as trusted.");
      }
    }
    console.log("Native host registration removed and this installation's host process stopped.");
    console.log("No files or logs were deleted.");
    console.log(`After this window closes, manually delete the distribution folder: ${appDir}`);
  } finally {
    rl.close();
  }
}

async function install() {
  const extensionPath = path.join(appDir, "BrowserTunnel-Firefox.xpi");
  if (process.execPath.toLowerCase() !== setupPath.toLowerCase()) throw new Error("Keep the name BrowserTunnel-Firefox-Setup.exe unchanged.");
  if (!fs.existsSync(extensionPath)) throw new Error("Keep the Firefox XPI beside the installer.");
  if (fs.existsSync(path.join(appDir, "BrowserTunnel-Chrome-Setup.exe"))) {
    throw new Error("Keep the Firefox and Chrome installations in separate folders.");
  }
  const extensionId = JSON.parse(sea.getAsset("extension/manifest.json", "utf8")).browser_specific_settings.gecko.id;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`Installation folder: ${appDir}`);
    console.log(`Keep this folder in place. Load the Firefox extension from: ${extensionPath}`);
    console.log("This XPI is unsigned and can only be loaded temporarily in standard Firefox.");
    const previousManifest = registeredManifest();
    if (previousManifest && path.resolve(previousManifest).toLowerCase() !== path.resolve(manifestPath).toLowerCase()) {
      console.log(`Another Firefox native host is registered at: ${previousManifest}`);
      if (!(await askYes(rl, "Replace its registration with this installation? [y/N]: "))) return;
      console.log("The previous installation's files are not changed, but Firefox will use this host instead.");
    }
    installPayload(appDir);
    registerHost(extensionId);
    createUninstallLauncher(appDir);
    console.log(`Uninstaller created: ${path.join(appDir, UNINSTALL_LAUNCHER)}`);
    console.log("Registered the native host for the current Windows user. Restart Firefox and load the extension.");
    while (!fs.existsSync(caPath) || !fs.existsSync(path.join(caDir, "ca-key.pem"))) {
      if (!(await askYes(rl, "CA not ready. Check again after restarting Firefox? [y/N]: "))) return;
    }
    const certificate = readCa(caPath);
    console.log(`CA SHA-256: ${certificate.fingerprint256}`);
    if (certificateIsTrusted(certificate.fingerprint.replaceAll(":", ""))) {
      console.log("This CA is already trusted by the current user.");
    } else if (await askYes(rl, "Trust this CA in Current User > Trusted Root? [y/N]: ")) {
      importCa(certificate);
      console.log("CA imported for the current user.");
    }
  } finally {
    rl.close();
  }
}

const firefoxNativeInvocation = process.argv.length >= 3 &&
  path.resolve(process.argv[2]).toLowerCase() === path.resolve(manifestPath).toLowerCase();
if (firefoxNativeInvocation) {
  const expectedId = JSON.parse(sea.getAsset("extension/manifest.json", "utf8")).browser_specific_settings.gecko.id;
  if (process.argv[3] !== expectedId) {
    console.error("Firefox add-on ID does not match the installed extension.");
    process.exitCode = 1;
  } else {
    const hostEntry = path.join(hostDir, "host.js");
    createRequire(hostEntry)(hostEntry);
  }
} else {
  const action = process.argv.includes("--uninstall") ? uninstall : install;
  action().catch(async (error) => {
    console.error(`Browser Tunnel error: ${error.message}`);
    process.exitCode = 1;
    if (process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try { await rl.question("Press Enter to close this window: "); } finally { rl.close(); }
    }
  });
}