const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { X509Certificate } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const sea = require("node:sea");
const readline = require("node:readline/promises");

const HOST_NAME = "com.rashidi.browsertunnel";
const REGISTRY_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
const appDir = path.dirname(process.execPath);
const setupPath = path.join(appDir, "BrowserTunnel-Chrome-Setup.exe");
const UNINSTALL_LAUNCHER = "BrowserTunnel-Chrome-Uninstall.cmd";
const hostDir = path.join(appDir, "native-host");
const manifestPath = path.join(hostDir, "local.browsertunnel.chrome.host.json");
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
  const launcher = '@echo off\r\nstart "" "%~dp0BrowserTunnel-Chrome-Setup.exe" --uninstall\r\n';
  fs.writeFileSync(path.join(root, UNINSTALL_LAUNCHER), launcher, "ascii");
}

function registerHost(extensionId) {
  const manifest = {
    name: HOST_NAME,
    description: "Browser Tunnel native messaging host",
    path: setupPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  run("reg.exe", ["add", REGISTRY_KEY, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
}

function registeredManifest() {
  return runPowerShell(`$ErrorActionPreference = 'Stop'
$key = 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}'
if (Test-Path -LiteralPath $key) {
  $value = (Get-Item -LiteralPath $key).GetValue('')
  if ($value) { [Console]::Write($value) }
}`).trim();
}

function unregisterHost() {
  const key = `HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const output = runPowerShell(`$ErrorActionPreference = 'Stop'
$key = ${quote(key)}
if (Test-Path -LiteralPath $key) {
  $actual = (Get-Item -LiteralPath $key).GetValue('')
  if (-not $actual -or [System.IO.Path]::GetFullPath($actual) -ine ${quote(path.resolve(manifestPath))}) {
    throw 'The Chrome native-host registration belongs to another installation.'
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
    console.log("First remove the unpacked Browser Tunnel extension from chrome://extensions.");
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

async function selfTest() {
  if (!payloadKeys("payload/native-host/").includes("payload/native-host/host.js") ||
      !payloadKeys("extension/").includes("extension/manifest.json")) throw new Error("Missing release assets.");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "browser-tunnel-test-"));
  let child;
  try {
    installPayload(sandbox);
    createUninstallLauncher(sandbox);
    const launcherPath = path.join(sandbox, UNINSTALL_LAUNCHER);
    if (fs.statSync(launcherPath).size > 1024 ||
      !fs.readFileSync(launcherPath, "ascii").includes('"%~dp0BrowserTunnel-Chrome-Setup.exe" --uninstall')) {
      throw new Error("Uninstaller launcher was not generated correctly.");
    }
    const sandboxExe = path.join(sandbox, "BrowserTunnel-Chrome-Setup.exe");
    fs.copyFileSync(process.execPath, sandboxExe);
    child = spawn(sandboxExe, ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"], {
      env: { ...process.env, LOCALAPPDATA: sandbox, PROXY_PORT: "0" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      let output = Buffer.alloc(0);
      let errors = "";
      const timer = setTimeout(() => reject(new Error(`Native host ping timed out: ${errors}`)), 20000);
      child.once("error", reject);
      child.stderr.on("data", (data) => { errors += data; });
      child.stdout.on("data", (data) => {
        output = Buffer.concat([output, data]);
        while (output.length >= 4 && output.length >= 4 + output.readUInt32LE(0)) {
          const length = output.readUInt32LE(0);
          const message = JSON.parse(output.subarray(4, length + 4));
          output = output.subarray(length + 4);
          if (message.id === "self-test" && message.pong) { clearTimeout(timer); resolve(); }
        }
      });
      const body = Buffer.from(JSON.stringify({ id: "self-test", ping: true }));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([header, body]));
    });
    readCa(path.join(sandbox, "native-host", "ca", "ca-cert.pem"));
    stopHostProcesses(sandboxExe);
    if (child.exitCode === null) await new Promise((resolve) => child.once("close", resolve));
    const otherFile = path.join(sandbox, "keep.txt");
    fs.writeFileSync(otherFile, "keep");
    if (!fs.existsSync(launcherPath) || !fs.existsSync(sandboxExe) ||
        !fs.existsSync(path.join(sandbox, "native-host", "ca", "ca-key.pem")) || !fs.existsSync(otherFile)) {
      throw new Error("Self-test unexpectedly removed files; uninstaller must leave files for manual deletion.");
    }
    console.log("Native messaging and exact-path process stop passed; installed files remain for manual deletion.");
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once("close", resolve));
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

async function install() {
  const extensionDir = path.join(appDir, "extension");
  if (process.execPath.toLowerCase() !== setupPath.toLowerCase()) throw new Error("Keep the name BrowserTunnel-Chrome-Setup.exe unchanged.");
  if (!fs.existsSync(path.join(extensionDir, "manifest.json"))) throw new Error("Keep the extension folder beside the installer.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`Installation folder: ${appDir}`);
    console.log(`Keep this folder in place. In chrome://extensions load the unpacked extension from: ${extensionDir}`);
    let extensionId = "";
    while (!/^[a-p]{32}$/.test(extensionId)) {
      extensionId = (await rl.question("Paste the 32-character extension ID: ")).trim();
      if (!/^[a-p]{32}$/.test(extensionId)) console.log("Invalid ID: use 32 lowercase letters from a to p.");
    }
    const previousManifest = registeredManifest();
    if (previousManifest && path.resolve(previousManifest).toLowerCase() !== path.resolve(manifestPath).toLowerCase()) {
      console.log(`Another Browser Tunnel native host is registered at: ${previousManifest}`);
      if (!(await askYes(rl, "Replace its registration with this installation? [y/N]: "))) return;
      console.log("The previous installation's files are not changed, but Chrome will use this host instead.");
    }
    installPayload(appDir);
    registerHost(extensionId);
    createUninstallLauncher(appDir);
    console.log(`Uninstaller created: ${path.join(appDir, UNINSTALL_LAUNCHER)}`);
    console.log("Registered the native host for the current Windows user. Restart Chrome and enable the extension.");
    while (!fs.existsSync(caPath) || !fs.existsSync(path.join(caDir, "ca-key.pem"))) {
      if (!(await askYes(rl, "CA not ready. Check again after restarting Chrome? [y/N]: "))) return;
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

if (process.argv.some((argument) => /^chrome-extension:\/\/[a-p]{32}\/$/.test(argument))) {
  const hostEntry = path.join(hostDir, "host.js");
  createRequire(hostEntry)(hostEntry);
} else {
  const action = process.argv.includes("--self-test") ? selfTest :
    process.argv.includes("--uninstall") ? uninstall : install;
  action().catch(async (error) => {
    console.error(`Browser Tunnel error: ${error.message}`);
    process.exitCode = 1;
    if (process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try { await rl.question("Press Enter to close this window: "); } finally { rl.close(); }
    }
  });
}