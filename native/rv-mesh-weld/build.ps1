# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
#
# Builds rv_mesh_weld.wasm (wasm32-unknown-unknown, raw C ABI) from this crate, copies it to
# src/core/import/rv_mesh_weld.wasm and rewrites WASM_PIN.json. Commit the .wasm, the pin and
# the source change TOGETHER (tests/rv-mesh-weld-wasm.node.test.ts checks the pin).
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File native/rv-mesh-weld/build.ps1 [-Test]
[CmdletBinding()]
param([switch]$Test)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$cargo = "$env:USERPROFILE\.cargo\bin\cargo.exe"
if (-not (Test-Path $cargo)) {
    $onPath = Get-Command cargo -ErrorAction SilentlyContinue
    if ($onPath) { $cargo = $onPath.Source }
    else { throw "cargo not found. Install rustup (https://rustup.rs), then: rustup target add wasm32-unknown-unknown" }
}

if ($Test) {
    & $cargo test
    if ($LASTEXITCODE -ne 0) { throw "cargo test failed ($LASTEXITCODE)" }
}

$wasmTarget = 'wasm32-unknown-unknown'
$prevFlags = $env:RUSTFLAGS
try {
    # Path-independent output: the checkout location must not leak into the binary.
    $env:RUSTFLAGS = "--remap-path-prefix=$PSScriptRoot=rv-mesh-weld --remap-path-prefix=$env:USERPROFILE=~"
    & $cargo build --release --lib --target $wasmTarget
    if ($LASTEXITCODE -ne 0) { throw "cargo build (wasm) failed ($LASTEXITCODE)" }
} finally {
    $env:RUSTFLAGS = $prevFlags
}

$built = Join-Path $PSScriptRoot "target/$wasmTarget/release/rv_mesh_weld.wasm"
$dest = Join-Path $PSScriptRoot '../../src/core/import/rv_mesh_weld.wasm'
Copy-Item $built $dest -Force
# plan-2651: crate-level third-party notices sidecar (sha256 + deps[]) next to the shipped WASM
& node (Join-Path $PSScriptRoot '../../scripts/write-wasm-deps.mjs') --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target $wasmTarget --wasm $dest
if ($LASTEXITCODE -ne 0) { throw "write-wasm-deps failed ($LASTEXITCODE)" }

# Export gate
$required = @('rvmw_abi_version', 'rvmw_algo_version', 'rvmw_alloc', 'rvmw_free', 'rvmw_weld',
              'rvmw_result_positions', 'rvmw_result_indices', 'rvmw_result_indices_len',
              'rvmw_result_prim_ranges', 'rvmw_result_splits', 'rvmw_result_splits_len',
              'rvmw_result_stats', 'rvmw_result_stats_len', 'rvmw_result_release')
$text = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($dest))
$missing = @($required | Where-Object { $text -notlike "*$_*" })
if ($missing.Count -gt 0) { throw "WASM export gate failed - missing: $($missing -join ', ')" }

# Pin: wasm sha256 + source sha256 (recipe in ABI.md: ordinal-sorted '/' paths of src/**/*.rs
# and Cargo.toml, each as UTF-8 "path\0content\0" with CRLF -> LF).
$sha = [System.Security.Cryptography.SHA256]::Create()
$wasmSha = ([System.BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($dest))) -replace '-', '').ToLowerInvariant()

$files = @('Cargo.toml') + @(Get-ChildItem -Path src -Recurse -Filter *.rs | ForEach-Object {
    $_.FullName.Substring($PSScriptRoot.Length).TrimStart('\', '/') -replace '\\', '/'
})
$files = [string[]]$files
[System.Array]::Sort($files, [System.StringComparer]::Ordinal)
$ms = New-Object System.IO.MemoryStream
$utf8 = New-Object System.Text.UTF8Encoding($false)
foreach ($f in $files) {
    $content = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot $f), $utf8) -replace "`r`n", "`n"
    $bytes = $utf8.GetBytes("$f`0$content`0")
    $ms.Write($bytes, 0, $bytes.Length)
}
$srcSha = ([System.BitConverter]::ToString($sha.ComputeHash($ms.ToArray())) -replace '-', '').ToLowerInvariant()

$pin = "{`n  `"wasmSha256`": `"$wasmSha`",`n  `"srcSha256`": `"$srcSha`",`n  `"abi`": 1,`n  `"algo`": 1`n}`n"
[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'WASM_PIN.json'), $pin, $utf8)
Write-Host "Built $dest ($((Get-Item $dest).Length) bytes), pin written (wasm $wasmSha)"
