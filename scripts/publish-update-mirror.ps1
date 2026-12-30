<#
.SYNOPSIS
    将 GitHub Release 产物同步到 OxiHelm 国内更新镜像（https://oxihelm.lyf0se.cn/updates/）。

.DESCRIPTION
    1. 通过本机代理从 GitHub Releases 下载指定 tag 的全部产物（本机直连 GitHub 较慢）；
    2. 使用 SHA256SUMS.txt 校验所有产物完整性；
    3. 上传到服务器静态目录 /opt/oxihelm-website/site/updates/<tag>/；
    4. 根据 CHANGELOG.md 对应版本段落生成 latest.json 清单并上传；
    5. 通过公网 HTTPS 验证 latest.json 与安装包可访问。

.EXAMPLE
    pwsh -File scripts/publish-update-mirror.ps1 -Tag v0.1.7
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Tag,
    [string]$Server = "root@47.112.28.74",
    [string]$SiteDir = "/opt/oxihelm-website/site/updates",
    [string]$PublicBase = "https://oxihelm.lyf0se.cn/updates",
    [string]$Proxy = "http://127.0.0.1:7890"
)

$ErrorActionPreference = "Stop"
$version = $Tag -replace '^v', ''
$repoRoot = Split-Path -Parent $PSScriptRoot
$workDir = Join-Path $env:TEMP "oxihelm-mirror-$Tag"
$ghBase = "https://github.com/lyf0se/OxiHelm/releases/download/$Tag"

Write-Host "[1/5] 下载 $Tag 产物到 $workDir ..."
Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

$names = @(
    "OxiHelm_${version}_x64-setup.exe",
    "OxiHelm_${version}_x64_zh-CN.msi",
    "OxiHelm_${version}_aarch64.dmg",
    "OxiHelm_${version}_amd64.deb",
    "OxiHelm_${version}_amd64.AppImage",
    "OxiHelm-${version}-1.x86_64.rpm",
    "OxiHelm_${version}_x86_64.tar.gz",
    "oxihelm-cli-mcp-x86_64-pc-windows-msvc.zip",
    "oxihelm-cli-mcp-aarch64-apple-darwin.tar.gz",
    "oxihelm-cli-mcp-x86_64-unknown-linux-gnu.tar.gz",
    "SHA256SUMS.txt"
)
foreach ($n in $names) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    curl.exe -sS -L --max-time 300 -x $Proxy -o (Join-Path $workDir $n) "$ghBase/$n"
    if ($LASTEXITCODE -ne 0) { throw "下载失败：$n" }
    $f = Get-Item (Join-Path $workDir $n)
    Write-Host ("  {0,-48} {1,10} bytes  {2,5:N1}s" -f $n, $f.Length, $sw.Elapsed.TotalSeconds)
}

Write-Host "[2/5] 校验 SHA256SUMS.txt ..."
$sums = Get-Content (Join-Path $workDir "SHA256SUMS.txt") | Where-Object { $_.Trim() }
foreach ($line in $sums) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
        $expect = $Matches[1].ToLower()
        $name = $Matches[2].Trim()
        $file = Join-Path $workDir $name
        if (Test-Path $file) {
            $actual = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
            if ($actual -ne $expect) { throw "SHA-256 不匹配：$name" }
        }
    }
}
Write-Host "  校验通过"

Write-Host "[3/5] 上传产物到 $Server`:$SiteDir/$Tag ..."
& ssh -o BatchMode=yes -o ConnectTimeout=10 $Server "mkdir -p $SiteDir/$Tag"
if ($LASTEXITCODE -ne 0) { throw "SSH 创建目录失败" }
& scp -o BatchMode=yes -o ConnectTimeout=10 (Join-Path $workDir "*") "${Server}:$SiteDir/$Tag/"
if ($LASTEXITCODE -ne 0) { throw "SCP 上传失败" }

Write-Host "[4/5] 生成并上传 latest.json ..."
$changelogPath = Join-Path $repoRoot "CHANGELOG.md"
$notesBody = ""
if (Test-Path $changelogPath) {
    $changelog = Get-Content $changelogPath -Raw -Encoding UTF8
    $start = $changelog.IndexOf("## [$version]")
    if ($start -ge 0) {
        $next = $changelog.IndexOf("`n## [", $start + 5)
        $section = if ($next -ge 0) { $changelog.Substring($start, $next - $start) } else { $changelog.Substring($start) }
        $notesBody = (($section -split "`n" | Select-Object -Skip 1) -join "`n").Trim()
    }
}

$assetBase = "$PublicBase/$Tag"
$assets = @()
foreach ($n in $names) { $assets += [ordered]@{ name = $n; url = "$assetBase/$n" } }
$manifest = [ordered]@{
    version     = $version
    name        = "OxiHelm $Tag"
    notes       = $notesBody
    publishedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    downloadUrl = "$PublicBase/"
    assets      = $assets
}
$manifestPath = Join-Path $workDir "latest.json"
$json = $manifest | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
& scp -o BatchMode=yes -o ConnectTimeout=10 $manifestPath "${Server}:$SiteDir/latest.json"
if ($LASTEXITCODE -ne 0) { throw "SCP 上传 latest.json 失败" }

Write-Host "[5/5] 验证公网访问 ..."
$head = curl.exe -sS -I --max-time 15 "$PublicBase/latest.json" | Select-Object -First 1
$assetHead = curl.exe -sS -I --max-time 15 "$assetBase/$($names[0])" | Select-Object -First 1
Write-Host "  latest.json -> $head"
Write-Host "  $($names[0]) -> $assetHead"

Write-Host "完成：$PublicBase/latest.json 已更新到 $Tag"
