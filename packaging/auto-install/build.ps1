param(
    [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) "release\ChromeTunnel-AutoInstall")
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$installerSource = Join-Path $PSScriptRoot "installer.cjs"
$nativeHostRoot = Join-Path $repoRoot "native-host"
$extensionRoot = Join-Path $repoRoot "extension"
$nodePath = (Get-Command node -ErrorAction Stop).Source
$outputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
$temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ("chrometunnel-sea-" + [guid]::NewGuid().ToString("N"))
$configPath = Join-Path $temporaryDirectory "sea-config.json"
$seaOutput = Join-Path $outputDirectory "ChromeTunnel-Setup.exe"

if (-not (Test-Path (Join-Path $nativeHostRoot "node_modules\node-forge"))) {
    throw "node-forge is missing. Install the native-host dependency before building the installer."
}

foreach ($artifact in @("ChromeTunnel-Uninstall.exe", "ChromeTunnel-Uninstall.cmd")) {
    if (Test-Path -LiteralPath (Join-Path $outputDirectory $artifact)) {
        throw "The output folder contains $artifact from an older or installed release. Choose a clean output folder."
    }
}

New-Item -ItemType Directory -Path $temporaryDirectory -Force | Out-Null
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null

try {
    $assets = [ordered]@{}
    Get-ChildItem -LiteralPath $nativeHostRoot -File -Recurse |
        Where-Object {
            $_.FullName -notmatch '[\\/]ca[\\/]' -and
            $_.Name -notlike '*.log' -and
            $_.Name -ne 'local.chrometunnel.host.json'
        } |
        ForEach-Object {
            $relative = $_.FullName.Substring($nativeHostRoot.Length + 1).Replace('\', '/')
            $assets["payload/native-host/$relative"] = $_.FullName
        }

    Get-ChildItem -LiteralPath $extensionRoot -File -Recurse |
        ForEach-Object {
            $relative = $_.FullName.Substring($extensionRoot.Length + 1).Replace('\', '/')
            $assets["extension/$relative"] = $_.FullName
        }

    $seaConfig = [ordered]@{
        main = $installerSource
        output = $seaOutput
        assets = $assets
        useSnapshot = $false
        useCodeCache = $false
        disableExperimentalSEAWarning = $true
    }
    $seaConfig | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $configPath -Encoding utf8

    Push-Location $repoRoot
    try {
        & $nodePath --build-sea $configPath
        if ($LASTEXITCODE -ne 0) { throw "Node.js SEA build failed with exit code $LASTEXITCODE." }
    } finally {
        Pop-Location
    }

    $extensionOutput = Join-Path $outputDirectory "extension"
    New-Item -ItemType Directory -Path $extensionOutput -Force | Out-Null
    Get-ChildItem -LiteralPath $extensionRoot | Copy-Item -Destination $extensionOutput -Recurse -Force
    Write-Host "Built installer: $seaOutput"
    Write-Host "Unpacked extension: $(Join-Path $outputDirectory 'extension')"
} finally {
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
}