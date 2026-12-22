# Thin CONNECT REST helper. Invoke-RvTestScope brackets scoped actions with finally.
function New-RvTwin {
    param([string]$BaseUrl = 'http://127.0.0.1:5100', [int]$TimeoutSec = 120, [string]$Tab)
    $headers = @{}
    if ($env:RV_CONNECT_KEY) { $headers['X-API-Key'] = $env:RV_CONNECT_KEY }
    [pscustomobject]@{ BaseUrl = $BaseUrl.TrimEnd('/'); TimeoutSec = $TimeoutSec; Tab = $Tab; Headers = $headers; Scope = $null }
}
function Invoke-RvCommand {
    param($Twin, [ValidateSet('query', 'execute')][string]$Door, [string]$Command, [hashtable]$Arguments)
    $body = @{ door = $Door; command = $Command; args = $Arguments }
    if ($Twin.Tab) { $body.tab = $Twin.Tab }
    $request = @{ Uri = "$($Twin.BaseUrl)/web/command"; Method = 'Post'; Headers = $Twin.Headers
        ContentType = 'application/json'; Body = ($body | ConvertTo-Json -Depth 30 -Compress); UseBasicParsing = $true }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $remaining = $Twin.TimeoutSec - $clock.Elapsed.TotalSeconds
        if ($remaining -le 0) { throw 'Command deadline exceeded; server job may still run' }
        $request.TimeoutSec = [int][Math]::Ceiling($remaining)
        $response = Invoke-WebRequest @request -ErrorAction Stop
        $reply = $response.Content | ConvertFrom-Json
        if ($reply.ok -ne $true) { throw "Command refused: $($response.Content)" }
        if ($response.StatusCode -ne 202) { return $reply.result }
        if ($reply.jobId -notmatch '^[0-9a-fA-F]{32}$') { throw 'Invalid jobId' }
        Start-Sleep -Milliseconds 200
        $request = @{ Uri = "$($Twin.BaseUrl)/web/command/jobs/$($reply.jobId)"; Method = 'Get'
            Headers = $Twin.Headers; UseBasicParsing = $true }
    }
}
function wait_signal {
    param($Twin, [string]$Name, $Value, [string]$Op = '==', [double]$TimeoutSec = 10)
    Invoke-RvCommand $Twin query sim.waitFor @{ signal = $Name; value = $Value; op = $Op; timeoutSec = $TimeoutSec }
}
function force {
    param($Twin, [string]$Name, $Value)
    if (-not $Twin.Scope) { throw 'Open a test scope first' }
    Invoke-RvCommand $Twin execute signal.force @{ name = $Name; value = $Value; scope = $Twin.Scope }
}
function unforce_all {
    param($Twin)
    if (-not $Twin.Scope) { throw 'Open a test scope first' }
    Invoke-RvCommand $Twin execute signal.unforceAll @{ scope = $Twin.Scope }
}
function press {
    param($Twin, [string]$Button, [string]$Panel, [int]$HoldMs = 300)
    $arguments = @{ button = $Button; holdMs = $HoldMs }
    if ($Panel) { $arguments.panel = $Panel }
    Invoke-RvCommand $Twin execute operatorPanel.press $arguments
}
function Invoke-RvTestScope {
    param($Twin, [string]$Name, [scriptblock]$Action)
    if ($Twin.Scope) { throw 'Nested scopes are not supported' }
    $opened = Invoke-RvCommand $Twin execute test.scope.begin @{ name = $Name }
    $token = $opened.token
    if (-not $token) { throw 'Scope begin returned no token' }
    $Twin.Scope = $token
    try { & $Action $Twin } finally {
        try {
            $closed = Invoke-RvCommand $Twin execute test.scope.end @{ token = $token }
            if ($closed.leftovers.Count -gt 0) { throw "Scope cleanup leftovers: $($closed.leftovers | ConvertTo-Json -Depth 20 -Compress)" }
        } finally { $Twin.Scope = $null }
    }
}
Export-ModuleMember -Function New-RvTwin, wait_signal, force, unforce_all, press, Invoke-RvTestScope
