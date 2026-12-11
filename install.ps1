param(
    [ValidateSet("nvidia-free", "ollama-4gb", "ollama-8gb", "custom")]
    [string]$Preset = "nvidia-free",
    [switch]$WithAntigravity,
    [switch]$PluginOnly,
    [string]$Owner = "triwahyu45",
    [string]$Repo = "OpenGravity",
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$RepoRoot = if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot "presets"))) {
    $PSScriptRoot
} else {
    $tmp = Join-Path $env:TEMP "opengravity-install"
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    $cloneUrl = "https://github.com/$Owner/$Repo.git"
    Write-Host "Cloning $Owner/$Repo..." -ForegroundColor Cyan
    git clone --depth 1 $cloneUrl $tmp | Out-Null
    $tmp
}

$OpenCodeDir    = Join-Path $HOME ".config\opencode"
$OpenGravityDir = Join-Path $HOME ".opengravity"
$BackupDir      = Join-Path $OpenCodeDir (".backups\opengravity_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

New-Item -ItemType Directory -Path $OpenCodeDir, (Join-Path $OpenCodeDir "plugins"), (Join-Path $OpenCodeDir "commands"), $OpenGravityDir, (Join-Path $OpenGravityDir "mcp"), (Join-Path $OpenGravityDir "bridge") -Force | Out-Null

if (-not $PluginOnly) {
    foreach ($f in @("opencode.json", "AGENTS.md")) {
        $src = Join-Path $OpenCodeDir $f
        if (Test-Path $src) {
            New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
            Copy-Item $src (Join-Path $BackupDir $f) -Force
        }
    }
    if (Test-Path $BackupDir) {
        Write-Host "[BACKUP] Existing OpenCode files backed up to $BackupDir" -ForegroundColor Yellow
    }

    Copy-Item (Join-Path $RepoRoot "plugins\opengravity-harness.ts") (Join-Path $OpenCodeDir "plugins\opengravity-harness.ts") -Force
    Copy-Item (Join-Path $RepoRoot "prompts\AGENTS.md") (Join-Path $OpenCodeDir "AGENTS.md") -Force
    Copy-Item (Join-Path $RepoRoot "commands\*.md") (Join-Path $OpenCodeDir "commands\") -Force
    Copy-Item (Join-Path $RepoRoot "mcp\*.mjs") (Join-Path $OpenGravityDir "mcp\") -Force
    Copy-Item (Join-Path $RepoRoot "bridge\opengravity_bridge.py") (Join-Path $OpenGravityDir "bridge\opengravity_bridge.py") -Force

    $PresetMap = @{
        "nvidia-free" = "nvidia-nim-3lane.json"
        "ollama-4gb"  = "ollama-local-4gb.json"
        "ollama-8gb"  = "ollama-local-8gb.json"
        "custom"      = "openai-compatible.json"
    }
    $PresetFile = Join-Path $RepoRoot ("presets\" + $PresetMap[$Preset])
    $OgEscaped  = ($OpenGravityDir -replace '\\', '/')
    $JsonText   = (Get-Content $PresetFile -Raw -Encoding UTF8).Replace("{OPENGRAVITY_DIR}", $OgEscaped)
    $TargetJson = Join-Path $OpenCodeDir "opencode.json"
    if ((Test-Path $TargetJson) -and -not $Force) {
        Write-Host "[INFO] Updating $TargetJson with preset '$Preset' (previous file saved in backup)." -ForegroundColor Cyan
    }
    Set-Content -Path $TargetJson -Value $JsonText -Encoding UTF8
}

if ($WithAntigravity -or $PluginOnly) {
    $AgyPlugin = Join-Path $HOME ".gemini\config\plugins\opengravity"
    if (Test-Path $AgyPlugin) {
        try {
            Remove-Item -Recurse -Force $AgyPlugin -ErrorAction Stop
        } catch {
            Write-Host "[INFO] $AgyPlugin is in use by Antigravity; updating plugin files in-place." -ForegroundColor Yellow
            $staleAgyRules = Join-Path $AgyPlugin "rules\antigravity"
            if (Test-Path $staleAgyRules) { Remove-Item -Recurse -Force $staleAgyRules -ErrorAction SilentlyContinue }
        }
    }
    New-Item -ItemType Directory -Path $AgyPlugin -Force | Out-Null
    foreach ($item in @("plugin.json", "hooks.json", "mcp_config.json", "LICENSE", "README.md")) {
        $p = Join-Path $RepoRoot $item
        if (Test-Path $p) { Copy-Item $p (Join-Path $AgyPlugin $item) -Force }
    }
    foreach ($dirName in @("assets", "dist", "bridge", "plugins", "presets", "prompts", "commands", "skills", "agents")) {
        $d = Join-Path $RepoRoot $dirName
        if (Test-Path $d) {
            $dstDir = Join-Path $AgyPlugin $dirName
            New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
            Copy-Item (Join-Path $d "*") $dstDir -Recurse -Force
        }
    }
    $PluginRulesSrc = Join-Path $RepoRoot "rules\AGENTS.md"
    if (Test-Path $PluginRulesSrc) {
        New-Item -ItemType Directory -Path (Join-Path $AgyPlugin "rules") -Force | Out-Null
        Copy-Item $PluginRulesSrc (Join-Path $AgyPlugin "rules\AGENTS.md") -Force
    }
    Get-ChildItem -Path $AgyPlugin -Directory -Recurse -Filter "__pycache__" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    Write-Host "[ANTIGRAVITY] Installed native OpenGravity plugin -> $AgyPlugin" -ForegroundColor Green
}

Write-Host "`n[OK] OpenGravity installed (preset: $Preset)!" -ForegroundColor Green
if ($Preset -eq "nvidia-free") {
    Write-Host "Next step: set NVIDIA_API_KEY (and optionally NVIDIA_API_KEY_2, NVIDIA_API_KEY_3) from build.nvidia.com, then launch OpenCode." -ForegroundColor Cyan
} elseif ($Preset -like "ollama-*") {
    Write-Host "Next step: ensure Ollama is running (ollama serve) and pull the preset model (e.g. ollama pull qwen3.5:4b)." -ForegroundColor Cyan
} else {
    Write-Host "Next step: set OPENGRAVITY_BASE_URL and OPENGRAVITY_API_KEY environment variables." -ForegroundColor Cyan
}
