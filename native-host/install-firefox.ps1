<#
.SYNOPSIS
  Registers the Browser Tunnel native messaging host for Firefox on Windows.

.PARAMETER AddonId
  The Firefox add-on ID in browser_specific_settings.gecko.id.

.PARAMETER Uninstall
  Removes only this script's Firefox registry entry. It does not delete files,
  CA certificates, or Chrome's native-host registration.
#>

param(
    [string]$AddonId = "browser-tunnel@rashidi.amirmahmoud",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

if ($AddonId -notmatch '^([A-Za-z0-9._-]+@[A-Za-z0-9._-]+|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\})$') {
    throw "AddonId must use Firefox's email-like or GUID add-on ID format."
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifestPath = Join-Path $scriptDir "local.browsertunnel.firefox.host.json"
$manifestTemplatePath = Join-Path $scriptDir "local.browsertunnel.firefox.host.template.json"
$hostBatPath = Join-Path $scriptDir "host.bat"
$registryKeyPath = "HKCU:\Software\Mozilla\NativeMessagingHosts\com.rashidi.browsertunnel"

if ($Uninstall) {
    if (Test-Path -LiteralPath $registryKeyPath) {
        $registeredPath = (Get-Item -LiteralPath $registryKeyPath).GetValue("")
        if (-not $registeredPath -or
            [System.IO.Path]::GetFullPath($registeredPath) -ine [System.IO.Path]::GetFullPath($manifestPath)) {
            throw "The Firefox native-host registration belongs to another installation; it was left unchanged."
        }
        Remove-Item -LiteralPath $registryKeyPath -Force
        Write-Host "Removed this installation's Firefox native-host registration."
    } else {
        Write-Host "No Firefox native-host registration was found."
    }
    return
}

if (-not (Test-Path -LiteralPath $manifestTemplatePath)) {
    throw "Could not find the Firefox host manifest template: $manifestTemplatePath"
}
if (-not (Test-Path -LiteralPath $hostBatPath)) {
    throw "Could not find host.bat next to the Firefox host manifest."
}

$existingPath = $null
if (Test-Path -LiteralPath $registryKeyPath) {
    $existingPath = (Get-Item -LiteralPath $registryKeyPath).GetValue("")
}
if ($existingPath -and
    [System.IO.Path]::GetFullPath($existingPath) -ine [System.IO.Path]::GetFullPath($manifestPath)) {
    throw "A different Firefox native-host installation is already registered at '$existingPath'. Resolve it before installing."
}

$manifest = Get-Content -LiteralPath $manifestTemplatePath -Raw | ConvertFrom-Json
$manifest.path = $hostBatPath
$manifest.allowed_extensions = @($AddonId)
$json = $manifest | ConvertTo-Json -Depth 5
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($manifestPath, $json, $utf8NoBom)

if (-not (Test-Path -LiteralPath $registryKeyPath)) {
    New-Item -Path $registryKeyPath -Force | Out-Null
}
Set-ItemProperty -LiteralPath $registryKeyPath -Name "(Default)" -Value $manifestPath

Write-Host "Registered Firefox native host for add-on ID: $AddonId"
Write-Host "Host manifest: $manifestPath"
Write-Host "Restart Firefox completely for the registration to take effect."
