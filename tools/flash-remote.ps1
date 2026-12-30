<#
  Прошивка Bluetooth-пульта ASUTP Timer.

  Зачем скрипт: arduino-cli требует, чтобы имя папки со скетчем совпадало с именем
  самого .ino, а версии прошивок лежат в prototypes/bt-remote/versions/<версия>/ble_btn.ino
  (одинаковое имя во всех версиях — ради чистого diff в Git). Поэтому собирать из папки
  версии нельзя: скрипт копирует нужный файл в одну рабочую папку и собирает/заливает
  уже оттуда.

  Использование:
    tools\flash-remote.ps1                  # прошить текущую версию
    tools\flash-remote.ps1 -Version v1      # откат на v1
    tools\flash-remote.ps1 -Version v2      # прошить v2
    tools\flash-remote.ps1 -Port COM7       # другой порт
    tools\flash-remote.ps1 -NoUpload        # только собрать, не заливать

  Перед прошивкой RX0 (D0) на Uno надо снять с платы: он же занят HM-10.

  ВАЖНО: файл сохранён в UTF-8 С BOM. Windows PowerShell 5.1 без BOM читает
  .ps1 как ANSI и ломает кириллицу («The string is missing the terminator»).
  Если правите файл — следите, чтобы BOM остался.
#>
[CmdletBinding()]
param(
    [string]$Version = 'current',
    [string]$Port = 'COM6',
    [string]$Fqbn = 'arduino:avr:uno',
    [string]$WorkDir = 'C:\tools\arduino\ble_btn',
    [switch]$NoUpload
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$versionsDir = Join-Path $repo 'prototypes\bt-remote\versions'

if ($Version -eq 'current') {
    $src = Join-Path $repo 'prototypes\bt-remote\ble_btn\ble_btn.ino'
    $label = 'текущая (ble_btn/ble_btn.ino)'
} else {
    # папка версии может называться «v1-...-ack-only» — ищем по началу имени
    $dir = Get-ChildItem $versionsDir -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq $Version -or $_.Name -like "$Version-*" } |
        Select-Object -First 1
    if (-not $dir) {
        Write-Host "Версия '$Version' не найдена." -ForegroundColor Red
        Write-Host "Доступны:" -ForegroundColor Yellow
        if (Test-Path $versionsDir) {
            Get-ChildItem $versionsDir -Directory | ForEach-Object { "  $($_.Name)" }
        }
        exit 1
    }
    $src = Join-Path $dir.FullName 'ble_btn.ino'
    $label = "архив $($dir.Name)"
}

if (-not (Test-Path $src)) {
    Write-Host "Нет файла скетча: $src" -ForegroundColor Red
    exit 1
}

Write-Host "Прошиваем: $label" -ForegroundColor Cyan
Write-Host "  источник: $src"

# arduino-cli требует совпадения имени папки и имени .ino — собираем из
# одной рабочей папки, куда копируем выбранную версию.
if (-not (Test-Path $WorkDir)) {
    New-Item -ItemType Directory -Path $WorkDir | Out-Null
}
Copy-Item $src (Join-Path $WorkDir 'ble_btn.ino') -Force
Write-Host "  скопировано в: $WorkDir"

Write-Host 'Собираем...' -ForegroundColor Cyan
& arduino-cli compile --fqbn $Fqbn $WorkDir
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Сборка не удалась.' -ForegroundColor Red
    exit $LASTEXITCODE
}

if ($NoUpload) {
    Write-Host 'Собрано (заливка пропущена).' -ForegroundColor Green
    exit 0
}

Write-Host "Заливаем на $Port..." -ForegroundColor Cyan
& arduino-cli upload -p $Port --fqbn $Fqbn $WorkDir
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Заливка не удалась.' -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host "Готово: $label" -ForegroundColor Green
