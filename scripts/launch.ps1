<#
.SYNOPSIS
    Starts an agent run (npm run cli -- agent) with the game in a window and its live viewer open in a browser.

.DESCRIPTION
    Runs from the repository root wherever it is called from. The agent runs the game windowed: --headless is never
    passed. The chosen config file supplies the viewer's port; everything else about the run comes from that file.

    Unless -NoBrowser is given, a background job polls the viewer page and opens it in the browser once it answers. The
    browser is never closed by this script. A warning from the job appears when the viewer does not answer in time.

.PARAMETER ProfileName
    The agent run's profile (letters, digits, "_" or "-"). Alias: -Profile.

.PARAMETER Config
    The agent config file. A relative path is resolved against the repository root. Defaults to config\agent.json.

.PARAMETER NoBrowser
    Does not open the viewer page. The viewer still runs.

.PARAMETER Continue
    Carries on the latest run that ended `split` (agent --continue). Needs a config with split mode.

.PARAMETER Browser
    The browser the viewer page opens in. It must exist unless -NoBrowser is given.

.EXAMPLE
    .\scripts\launch.ps1 -Profile harness_play

.EXAMPLE
    .\scripts\launch.ps1 -Config config\agent.openrouter.json -NoBrowser
#>
[CmdletBinding()]
param(
    [Alias('Profile')]
    [string]$ProfileName,

    [string]$Config,

    [switch]$NoBrowser,

    [switch]$Continue,

    [string]$Browser = 'F:\FirefoxPortable\FirefoxPortable.exe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
# The browser job polls the viewer page for this long, every poll interval.
$pollTimeoutSeconds = 60
$pollIntervalMs = 250

# Resolve the config file against the repository, as the CLI does when it starts from the repository root.
if ([string]::IsNullOrWhiteSpace($Config)) {
    $configPath = Join-Path $repoRoot 'config\agent.json'
}
elseif ([System.IO.Path]::IsPathRooted($Config)) {
    $configPath = $Config
}
else {
    $configPath = Join-Path $repoRoot $Config
}
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "config not found: $configPath"
}

if (-not $NoBrowser -and -not (Test-Path -LiteralPath $Browser -PathType Leaf)) {
    throw "browser not found: $Browser (pass -Browser <path to the browser> or -NoBrowser)"
}

$npmArgs = @('run', 'cli', '--', 'agent')
if ($PSBoundParameters.ContainsKey('ProfileName')) {
    $npmArgs += @('--profile', $ProfileName)
}
if (-not [string]::IsNullOrWhiteSpace($Config)) {
    $npmArgs += @('--config', $configPath)
}

if ($Continue) {
    $npmArgs += '--continue'
}

$job = $null
if (-not $NoBrowser) {
    $port = [int](Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).viewer.port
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
