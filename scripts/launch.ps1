<#
.SYNOPSIS
    Starts the interactive launcher (npm run cli -- launch) with the game in a window.

.DESCRIPTION
    Runs from the repository root wherever it is called from. The game always opens windowed: --headless is never
    passed. The launcher is a REPL, so npm gets the console's stdin.

.PARAMETER ProfileName
    The launcher profile to use (letters, digits, "_" or "-"). Alias: -Profile.

.PARAMETER Fresh
    Starts the profile from a clean state.

.PARAMETER TimeScale
    The game's time scale factor. Passed only when given.

.PARAMETER Dev
    Enables the bridge's dev methods (testing only).

.EXAMPLE
    .\scripts\launch.ps1 -Profile harness_play -Fresh
#>
[CmdletBinding()]
param(
    [Alias('Profile')]
    [string]$ProfileName,

    [switch]$Fresh,

    [double]$TimeScale,

    [switch]$Dev
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$npmArgs = @('run', 'cli', '--', 'launch')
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

Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    & npm @npmArgs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
