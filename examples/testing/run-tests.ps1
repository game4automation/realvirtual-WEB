# Run commissioning cases and stop the headless service in finally.
# Document is required when using a project root.
# Exit: 0 pass (also skipped), 2 red tests, 3 run error, 10-27 startup, 1 other startup.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ConnectExe,
    [Parameter(Mandatory = $true)][string]$Project,
    [Parameter(Mandatory = $true)][string]$ProjectRoot,
    [Parameter(Mandatory = $true)][string]$Document,
    [string]$Tests = 'tests/*.test.json',
    [string]$JUnit = 'out/junit.xml',
    [ValidateRange(1, 65535)][int]$Port = 5100
)
$ErrorActionPreference = 'Stop'
$ConnectExe = (Resolve-Path -LiteralPath $ConnectExe).Path
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$JUnit = [IO.Path]::GetFullPath($JUnit)
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($JUnit))
# Use a dedicated gateway/port: another client must not start a service concurrently.
$headers = @{}
if ($env:RV_CONNECT_KEY) { $headers['X-API-Key'] = $env:RV_CONNECT_KEY }
try {
    $service = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/web/service" -Headers $headers -TimeoutSec 5
    if ($service.state -ne 'stopped') { throw 'Port already has an active headless service. Use a dedicated port.' }
} catch {
    # Only connection refused means a cold gateway. Auth/status failures must not be ignored.
    $cause = $_.Exception
    while ($cause.InnerException) { $cause = $cause.InnerException }
    if (($cause -isnot [Net.Sockets.SocketException]) -or
        ($cause.SocketErrorCode -ne [Net.Sockets.SocketError]::ConnectionRefused)) { throw }
}
# realvirtual-Connect.exe is a Windows GUI program: the call operator would not wait for it and would
# leave no exit code. Wait for this one process only: a cold start leaves a detached gateway running on
# purpose, and Start-Process -Wait would wait for that child too. Arguments with spaces are quoted here.
function Invoke-Connect([string[]]$Arguments) {
    $quoted = $Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
    $process = Start-Process -FilePath $ConnectExe -ArgumentList $quoted -PassThru -NoNewWindow
    $null = $process.Handle  # keep the handle, otherwise ExitCode stays empty after the exit
    $process.WaitForExit()
    return $process.ExitCode
}
$exitCode = 3
try {
    $exitCode = Invoke-Connect @('--headless', '--run-tests', '--project', $Project, '--project-root', $ProjectRoot, '--document', $Document,
        '--tests', $Tests, '--junit', $JUnit, '--port', "$Port")
} finally {
    try {
        $stopCode = Invoke-Connect @('--headless-stop', '--port', "$Port")
        if ($stopCode -ne 0) { Write-Warning "Headless stop returned $stopCode" }
    } catch { Write-Warning "Headless stop failed: $_" }
}
exit $exitCode
