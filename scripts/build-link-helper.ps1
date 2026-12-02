<#
  Compile le helper Link (C++ + SDK Ableton Link officiel).

  Sortie : resources\link-helper\link-helper.exe
  CRT statique (/MT) : l'exe n'a besoin d'aucun runtime Visual C++ installé.

  L'exit code 0 = build OK, 1 = échec (message sur stderr).
#>
param(
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$helperDir = Join-Path $root 'helper\link-helper'
$sdkInclude = Join-Path $helperDir 'vendor\ableton-link-sdk\include'
# Le SDK inclut ableton/platforms/asio/AsioWrapper.hpp -> asio.hpp (sous-module
# officiel du SDK, commit 8806a680) : ses en-tetes sont requis a la compilation.
$asioInclude = Join-Path $helperDir 'vendor\asio-standalone\include'
$srcFile = Join-Path $helperDir 'src\link_helper.cpp'
$outDir = Join-Path $root 'resources\link-helper'
$outExe = Join-Path $outDir 'link-helper.exe'

function Write-Step($msg) {
  if (-not $Quiet) { Write-Host "[link-helper] $msg" }
}

if (-not (Test-Path $sdkInclude)) {
  Write-Error "En-tetes du SDK Link introuvables : $sdkInclude"
  exit 1
}
if (-not (Test-Path $asioInclude)) {
  Write-Error "En-tetes ASIO introuvables : $asioInclude"
  exit 1
}
if (-not (Test-Path $srcFile)) {
  Write-Error "Source introuvable : $srcFile"
  exit 1
}

# ── Localisation de l'environnement MSVC ──────────────────────────────────
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) {
  Write-Error "vswhere introuvable (Visual Studio Build Tools absent ?)"
  exit 1
}
$vcPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vcPath) {
  Write-Error "Aucune installation MSVC avec les outils C++ (composant VC.Tools.x86.x64) trouvee."
  exit 1
}
$vcvars = Join-Path $vcPath 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) {
  Write-Error "vcvars64.bat introuvable : $vcvars"
  exit 1
}

New-Item -ItemType Directory -Path $outDir -Force | Out-Null

$clArgs = @(
  '/nologo'
  '/std:c++17'
  '/EHsc'
  '/O2'
  '/MT'
  '/W3'
  '/DWIN32_LEAN_AND_MEAN'
  # Macros exigees par le SDK Ableton Link (README oficial, section
  # "Other Build Systems") :
  #   LINK_PLATFORM_WINDOWS   -> selection de la plateforme
  #   INCL_EXTRA_HTON_FUNCTIONS-> htonll()/ntohll() (absent sinon du SDK Win)
  #   _WIN32_WINNT            -> epingle par le SDK
  #   ASIO_STANDALONE / ASIO_NO_TYPEID / ASIO_VERSION_NAMESPACE
  #                            -> configuration d'Asio (comme AbletonLinkConfig.cmake)
  '/DLINK_PLATFORM_WINDOWS=1'
  '/DINCL_EXTRA_HTON_FUNCTIONS=1'
  '/DASIO_STANDALONE=1'
  '/DASIO_NO_TYPEID=1'
  '/DASIO_VERSION_NAMESPACE=lm_link_asio'
  '/D_WIN32_WINNT=0x0601'
  "/I`"$sdkInclude`""
  "/I`"$asioInclude`""
  "`"$srcFile`""
  # /Fo avec un fichier explicite : un repertoire termine par "\" echappe le
  # guillemet dans cmd.exe et concatene les arguments suivants.
  "/Fo:`"$outDir\link_helper.obj`""
  "/Fe:`"$outExe`""
  '/link'
  '/INCREMENTAL:NO'
  'ws2_32.lib'
)

$cmdLine = "`"$vcvars`" >nul 2>&1 && cl.exe $($clArgs -join ' ')"
Write-Step "compilation avec $vcPath"

$output = & cmd.exe /c $cmdLine 2>&1
$exitCode = $LASTEXITCODE

if (-not $Quiet) {
  $output | ForEach-Object { Write-Host $_ }
}

if ($exitCode -ne 0) {
  Write-Error "Echec de la compilation du helper Link (exit $exitCode)"
  exit 1
}
if (-not (Test-Path $outExe)) {
  Write-Error "Le binaire n'a pas ete produit : $outExe"
  exit 1
}

$sizeKb = [math]::Round((Get-Item $outExe).Length / 1KB, 1)
Write-Step "OK : $outExe ($sizeKb Ko)"
exit 0
