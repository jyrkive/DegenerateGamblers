$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    npm run cli -- memory view
    $exitCode = $LASTEXITCODE
}
finally {
    Pop-Location
}
exit $exitCode
