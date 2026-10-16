<#
.SYNOPSIS
    Starts the interactive launcher (npm run cli -- launch) with the game in a window and its live viewer open in a browser.

.DESCRIPTION
    Runs from the repository root wherever it is called from. The game always opens windowed: --headless is never
    passed. The launcher is a REPL, so npm gets the console's stdin.

    The launcher serves the live viewer on the port from config/agent.json unless -ViewerPort is given. Unless -NoBrowser
    is given, a background job polls the viewer page and opens it in the browser once it answers. The browser is never
    closed by this script. A warning from the job appears when the launcher exits.

.PARAMETER ProfileName
    The launcher profile to use (letters, digits, "_" or "-"). Alias: -Profile.

.PARAMETER Fresh
    Starts the profile from a clean state.

.PARAMETER TimeScale
    The game's time scale factor. Passed only when given.

.PARAMETER Dev
    Enables the bridge's dev methods (testing only).

.PARAMETER ViewerPort
    The viewer's port, passed as --viewer-port. Without it the port in config/agent.json is used.

.PARAMETER NoBrowser
    Does not open the viewer page. The viewer still runs.

.PARAMETER Browser
    The browser the viewer page opens in. It must exist unless -NoBrowser is given.

.EXAMPLE
    .\scripts\launch.ps1 -Profile harness_play -Fresh
#>
[CmdletBinding()]
param(
    [Alias('Profile')]
    [string]$ProfileName,

    [switch]$Fresh,

    [double]$TimeScale,

    [switch]$Dev,

    [ValidateRange(1, 65535)]
    [int]$ViewerPort,

    [switch]$NoBrowser,

    [string]$Browser = 'F:\FirefoxPortable\FirefoxPortable.exe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
# The browser job polls the viewer page for this long, every poll interval.
$pollTimeoutSeconds = 60
$pollIntervalMs = 250

if (-not $NoBrowser -and -not (Test-Path -LiteralPath $Browser -PathType Leaf)) {
    throw "browser not found: $Browser (pass -Browser <path to the browser> or -NoBrowser)"
}

$npmArgs = @('run', 'cli', '--', 'agent')
if ($PSBoundParameters.ContainsKey('ProfileName')) {
    $npmArgs += @('--profile', $ProfileName)
}
if ($Fresh) {
    $npmArgs += '--fresh'
}
if ($PSBoundParameters.ContainsKey('TimeScale')) {
    $npmArgs += @('--time-scale', $TimeScale.ToString([System.Globalization.CultureInfo]::InvariantCulture))
}
if ($Dev) {
    $npmArgs += '--dev'
}
if ($PSBoundParameters.ContainsKey('ViewerPort')) {
    $npmArgs += @('--viewer-port', [string]$ViewerPort)
}

$job = $null
if (-not $NoBrowser) {
    if ($PSBoundParameters.ContainsKey('ViewerPort')) {
        $port = $ViewerPort
    }
    else {
        $port = [int](Get-Content -LiteralPath (Join-Path $repoRoot 'config\agent.json') -Raw | ConvertFrom-Json).viewer.port
    }
    $url = "http://127.0.0.1:$port/"
    # The page is the viewer's: its markup has the feed. Another server on the same port does not count.
    $job = Start-Job -Name 'dndg-viewer-browser' -ArgumentList $url, $Browser, $pollIntervalMs, $pollTimeoutSeconds -ScriptBlock {
        param($Url, $BrowserPath, $IntervalMs, $TimeoutSeconds)
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        while ((Get-Date) -lt $deadline) {
            try {
                $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
                if ($response.Content -match 'id="feed"') {
                    Start-Process -FilePath $BrowserPath -ArgumentList $Url
                    return
                }
            }
            catch {
                # Not listening yet: poll again.
            }
            Start-Sleep -Milliseconds $IntervalMs
        }
        Write-Warning "the viewer page did not answer at $Url within $TimeoutSeconds s; no browser was opened"
    }
}

Push-Location $repoRoot
try {
    & npm @npmArgs
    $exitCode = $LASTEXITCODE
}
finally {
    Pop-Location
    if ($null -ne $job) {
        Stop-Job -Job $job -ErrorAction SilentlyContinue
        Receive-Job -Job $job -ErrorAction SilentlyContinue
        Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
    }
}
exit $exitCode
