$ErrorActionPreference = 'Stop'

# Git Bash's unzip is absent on some Windows runner images.
$url = 'https://github.com/axodotdev/cargo-dist/releases/download/v0.32.0/cargo-dist-x86_64-pc-windows-msvc.zip'
$sha256 = '26e845cabff12a92911ce960af73a86c8f9b2b2d9072b01dfe5b662acf044fa3'
$archive = Join-Path $env:RUNNER_TEMP 'cargo-dist.zip'
$bin = Join-Path $env:RUNNER_TEMP 'cargo-dist'

Invoke-WebRequest -Uri $url -OutFile $archive -MaximumRetryCount 5 -RetryIntervalSec 2
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $sha256) {
    throw 'cargo-dist archive checksum mismatch'
}
Expand-Archive -Path $archive -DestinationPath $bin
Add-Content -Path $env:GITHUB_PATH -Value $bin
