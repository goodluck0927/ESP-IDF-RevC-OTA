# run_host_tests.ps1 - reproducible host-build entry for the C3 M0 portable
# test suite (T2, 2026-11-16). Compiles the portable firmware core with a
# host C17 compiler and runs test_portable.c for real (no cross-compile
# masquerade), then runs the pure-Python check_vectors.py golden checks.
#
# Usage:
#   powershell -File run_host_tests.ps1 [-Zig <zig.exe>]
#   (PowerShell 5.1 needs the script's execution policy to allow running it;
#   use your normal approved policy - do NOT add policy-skip flags.)
#
# Compiler resolution order:
#   1. -Zig parameter (any clang-compatible cc: zig cc, clang, gcc)
#   2. $env:HOST_CC
#   3. zig/gcc/clang/cc found on PATH
# If no compiler is found the script prints the exact reason and exits 2.
# Tool version is echoed for the evidence record.

param(
    [string]$Zig = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$main = Join-Path $here "..\main"
# Keep host-test binaries inside firmware/c3/build/ (already gitignored via
# "firmware/*/build/") so no new untracked paths appear at repo root.
$outDir = Join-Path $here "..\build\host_tests"
$out = Join-Path $outDir "test_portable.exe"

function Find-CC {
    if ($Zig -ne "" -and (Test-Path $Zig)) { return @($Zig, @()) }
    if ($env:HOST_CC -and (Test-Path $env:HOST_CC)) { return @($env:HOST_CC, @()) }
    foreach ($exe in @("zig.exe", "gcc.exe", "clang.exe", "cc.exe")) {
        $hit = Get-Command $exe -ErrorAction SilentlyContinue
        if ($hit) { return @($hit.Source, @()) }
    }
    return @($null, @())
}

New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$cc = $null
$found = Find-CC
$cc = $found[0]
if (-not $cc) {
    Write-Output "NO HOST C COMPILER FOUND (zig/gcc/clang/cc)."
    Write-Output "Get portable Zig from https://ziglang.org/download/ (verify SHA256),"
    Write-Output "then re-run:  .\run_host_tests.ps1 -Zig <path-to-zig.exe>"
    exit 2
}

# zig cc is a clang C17 frontend; gcc/clang accept -std=c17 too (gcc>=8).
$srcs = @(
    (Join-Path $here "test_portable.c"),
    (Join-Path $main "crc32.c"),
    (Join-Path $main "semver.c"),
    (Join-Path $main "mini_json.c"),
    (Join-Path $main "rpc_frame.c"),
    (Join-Path $main "manifest.c"),
    (Join-Path $main "fw_config.c"),
    (Join-Path $main "ev_ring.c"),
    (Join-Path $main "confirm_policy.c")
)

Write-Output "CC      : $cc"
$prev = $ErrorActionPreference
$ErrorActionPreference = "Continue"
if ($cc -match 'zig(\.exe)?$') {
    & $cc version | Select-Object -First 1
} else {
    & $cc --version 2>&1 | Select-Object -First 1
}
$ErrorActionPreference = $prev
Write-Output "SOURCES : $($srcs.Count) files"

# Compile (first arg set: 'cc' subcommand for zig, direct invocation otherwise)
$ccArgs = @()
if ($cc -match 'zig(\.exe)?$') { $ccArgs = @("cc") }
$ccArgs += @("-std=c17", "-DFW_HOST_BUILD", "-Wall", "-Wextra", "-I", $main) + $srcs + @("-o", $out)

& $cc @ccArgs
$compile_exit = $LASTEXITCODE
Write-Output "COMPILE_EXIT=$compile_exit"
if ($compile_exit -ne 0) { exit $compile_exit }

& $out
$run_exit = $LASTEXITCODE
Write-Output "RUN_EXIT=$run_exit"
if ($run_exit -ne 0) { exit $run_exit }

# Golden vectors (pure Python, no compiler needed)
$py = Get-Command python -ErrorAction SilentlyContinue
if ($py) {
    & $py.Source (Join-Path $here "check_vectors.py")
    $py_exit = $LASTEXITCODE
    Write-Output "VECTORS_EXIT=$py_exit"
    if ($py_exit -ne 0) { exit $py_exit }
} else {
    Write-Output "python not found; skipped check_vectors.py (VECTORS_SKIPPED)"
}

Write-Output "HOST TESTS: PASS"
exit 0
