# 클립보드에 복사해 둔 값을 화면에 보이지 않게 Cloudflare 비밀값으로 등록합니다.
# 사용: .\put-secret-from-clipboard.ps1 GOOGLE_CLIENT_SECRET
param([Parameter(Mandatory)][string]$Name)
$v = (Get-Clipboard -Raw)
if (-not $v) { Write-Output "클립보드가 비어 있습니다."; exit 1 }
$v = $v.Trim()
Write-Output ("클립보드 값 길이: {0}자 (내용은 표시하지 않음)" -f $v.Length)
$env:WRANGLER_HIDE_BANNER = "true"
$v | npx wrangler secret put $Name 2>&1 | Where-Object { $_ -notmatch "telemetry" }
Set-Clipboard -Value " "
Write-Output "등록 후 클립보드를 비웠습니다."
