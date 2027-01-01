param(
    [string]$AddonId = "browser-tunnel@rashidi.amirmahmoud",
    [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) "release\BrowserTunnel-Firefox")
)

$ErrorActionPreference = "Stop"
if ($AddonId -notmatch '^([A-Za-z0-9._-]+@[A-Za-z0-9._-]+|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\})$') {
    throw "AddonId must use Firefox's email-like or GUID add-on ID format."
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$extensionRoot = Join-Path $repoRoot "extension\firefox"
$nativeHostRoot = Join-Path $repoRoot "native-host"
$nodePath = (Get-Command node -ErrorAction Stop).Source
$outputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
$temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ("browser-tunnel-firefox-" + [guid]::NewGuid().ToString("N"))
$stageDirectory = Join-Path $temporaryDirectory "extension"
$zipPath = Join-Path $temporaryDirectory "BrowserTunnel-Firefox.zip"
$xpiPath = Join-Path $outputDirectory "BrowserTunnel-Firefox.xpi"
$seaOutput = Join-Path $outputDirectory "BrowserTunnel-Firefox-Setup.exe"
$configPath = Join-Path $temporaryDirectory "sea-config.json"

if (-not (Test-Path -LiteralPath (Join-Path $nativeHostRoot "node_modules\node-forge"))) {
    throw "node-forge is missing. Install the native-host dependency before building."
}
if (Test-Path -LiteralPath (Join-Path $outputDirectory "BrowserTunnel-Firefox-Uninstall.cmd")) {
    throw "The output folder contains an installed release. Choose a clean output folder."
}

try {
    New-Item -ItemType Directory -Path $stageDirectory -Force | Out-Null
    New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
    Get-ChildItem -LiteralPath $extensionRoot -Force |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $stageDirectory -Recurse -Force }

    $manifestPath = Join-Path $stageDirectory "manifest.json"
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $manifest.browser_specific_settings.gecko.id = $AddonId
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 10), $utf8NoBom)

    Compress-Archive -Path (Join-Path $stageDirectory "*") -DestinationPath $zipPath -CompressionLevel Optimal
    Move-Item -LiteralPath $zipPath -Destination $xpiPath -Force

    $assets = [ordered]@{}
    Get-ChildItem -LiteralPath $nativeHostRoot -File -Recurse |
        Where-Object {
            $_.FullName -notmatch '[\\/]ca[\\/]' -and
            $_.Name -notlike '*.log' -and
            $_.Name -notlike 'local.*.host*.json'
        } |
        ForEach-Object {
            $relative = $_.FullName.Substring($nativeHostRoot.Length + 1).Replace('\', '/')
            $assets["payload/native-host/$relative"] = $_.FullName
        }
    $assets["extension/manifest.json"] = $manifestPath
    $seaConfig = [ordered]@{
        main = (Join-Path $PSScriptRoot "installer.cjs")
        output = $seaOutput
        assets = $assets
        useSnapshot = $false
        useCodeCache = $false
        disableExperimentalSEAWarning = $true
    }
    $seaConfig | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $configPath -Encoding utf8
    & $nodePath --build-sea $configPath
    if ($LASTEXITCODE -ne 0) { throw "Node.js SEA build failed with exit code $LASTEXITCODE." }

    Write-Host "Firefox extension: $xpiPath"
    Write-Host "Firefox installer: $seaOutput"
    Write-Host "Add-on ID: $AddonId"
    Write-Warning "The XPI is unsigned and has not been approved by Mozilla."
} finally {
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
