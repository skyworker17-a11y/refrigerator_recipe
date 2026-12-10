# OpenRouter 텍스트/이미지 인식 테스트 (PowerShell 내장 기능만 사용). 키는 출력하지 않음.
param([string]$Which = 'all')

$TextModel   = 'nvidia/nemotron-3-ultra-550b-a55b:free'
$VisionModel = 'nvidia/nemotron-3.5-super-vl:free'

# .env 읽기
$envMap = @{}
Get-Content (Join-Path $PSScriptRoot '.env') -Encoding UTF8 | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $envMap[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
    }
}
$base = if ($envMap['OPENROUTER_BASE_URL']) { $envMap['OPENROUTER_BASE_URL'] } else { 'https://openrouter.ai/api/v1' }

function Invoke-Chat($model, $content) {
    $body = @{ model = $model; max_tokens = 300; messages = @(@{ role = 'user'; content = $content }) } |
        ConvertTo-Json -Depth 10 -Compress
    try {
        $r = Invoke-WebRequest -Uri "$base/chat/completions" -Method Post -UseBasicParsing -TimeoutSec 120 `
            -Headers @{ Authorization = "Bearer $($envMap['OPENROUTER_API_KEY'])" } `
            -ContentType 'application/json; charset=utf-8' `
            -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
        $text = [System.Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray())
        return @{ Status = [int]$r.StatusCode; Json = ($text | ConvertFrom-Json) }
    } catch {
        $status = $null; $err = $_.Exception.Message
        if ($_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
            $sr = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
            $err = $sr.ReadToEnd()
            if ($err.Length -gt 500) { $err = $err.Substring(0, 500) }
        }
        return @{ Status = $status; Error = $err }
    }
}

function Show-Result($title, $res) {
    Write-Output ""
    Write-Output "===== $title ====="
    Write-Output "HTTP status: $($res.Status)"
    if ($res.Json) {
        $msg = $res.Json.choices[0].message
        Write-Output "model: $($res.Json.model)"
        Write-Output "answer:"
        if ($msg.content) { Write-Output $msg.content.Trim() } else { Write-Output "(empty content)"; if ($msg.reasoning) { Write-Output "reasoning: $($msg.reasoning)" } }
        Write-Output "usage: $($res.Json.usage | ConvertTo-Json -Compress)"
    } else {
        Write-Output "error: $($res.Error)"
    }
}

if ($Which -in 'text', 'all') {
    $res = Invoke-Chat $TextModel '한국어로 한 문장으로 자기소개를 해줘.'
    Show-Result "텍스트 생성 / $TextModel" $res
}

if ($Which -in 'image', 'all') {
    # 파란 배경 + 빨간 원 PNG 생성
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap 256, 256
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(30, 60, 200))
    $g.FillEllipse([System.Drawing.Brushes]::Red, 64, 64, 128, 128)
    $g.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $uri = 'data:image/png;base64,' + [Convert]::ToBase64String($ms.ToArray())
    $content = @(
        @{ type = 'text'; text = '이 이미지에 무엇이 보이는지 한국어로 간단히 설명해줘. 색과 모양을 포함해서.' },
        @{ type = 'image_url'; image_url = @{ url = $uri } }
    )
    $res = Invoke-Chat $VisionModel $content
    Show-Result "이미지 인식 / $VisionModel (입력: 파란 배경 + 빨간 원)" $res
}
