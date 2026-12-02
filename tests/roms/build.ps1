param(
    [string]$Name = ""
)

$ErrorActionPreference = "Stop"

function Find-Tool($candidates, $fallbackCmd) {
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    $cmd = Get-Command $fallbackCmd -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "Could not locate $fallbackCmd. Set DEVKITPRO/DEVKITARM or install devkitPro."
}

$dkpRoots = @($env:DEVKITPRO, "D:\devkitPro", "C:\devkitPro") | Where-Object { $_ }
$gccCandidates = @()
$objcopyCandidates = @()
if ($env:DEVKITARM) {
    $gccCandidates += "$env:DEVKITARM\bin\arm-none-eabi-gcc.exe"
    $objcopyCandidates += "$env:DEVKITARM\bin\arm-none-eabi-objcopy.exe"
}
$gccCandidates += $dkpRoots | ForEach-Object { "$_\devkitARM\bin\arm-none-eabi-gcc.exe" }
$objcopyCandidates += $dkpRoots | ForEach-Object { "$_\devkitARM\bin\arm-none-eabi-objcopy.exe" }
$gbafixCandidates = $dkpRoots | ForEach-Object { "$_\tools\bin\gbafix.exe" }

$gcc = Find-Tool $gccCandidates "arm-none-eabi-gcc"
$objcopy = Find-Tool $objcopyCandidates "arm-none-eabi-objcopy"
$gbafix = Find-Tool $gbafixCandidates "gbafix"
$env:PATH = "$(Split-Path $gcc);$(Split-Path $gbafix);$env:PATH"

$romsDir = $PSScriptRoot
$sources = if ($Name) {
    $p = if ($Name.EndsWith(".c")) { Join-Path $romsDir $Name } else { Join-Path $romsDir "$Name.c" }
    if (-not (Test-Path $p)) { throw "Source file not found: $p" }
    @(Get-Item $p)
} else {
    Get-ChildItem -Path $romsDir -Filter "*.c" | Sort-Object Name
}

foreach ($src in $sources) {
    $base = [System.IO.Path]::GetFileNameWithoutExtension($src.Name)
    $elf = Join-Path $romsDir "$base.elf"
    $gba = Join-Path $romsDir "$base.gba"
    Write-Host "Building $base.gba ..."
    & $gcc -mcpu=arm7tdmi -mtune=arm7tdmi -mthumb-interwork -O2 -Wall -Wextra -I "$romsDir" "-specs=gba.specs" "$($src.FullName)" -o "$elf"
    if ($LASTEXITCODE -ne 0) { throw "gcc failed for $($src.Name)" }
    & $objcopy -O binary "$elf" "$gba"
    if ($LASTEXITCODE -ne 0) { throw "objcopy failed for $($src.Name)" }
    & $gbafix "$gba" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "gbafix failed for $($src.Name)" }
    Remove-Item -Force "$elf" -ErrorAction SilentlyContinue
}

Write-Host "Built $($sources.Count) ROM(s) successfully."
