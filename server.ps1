# 냉장고 셰프 - 로컬 서버 (PowerShell 내장 기능만 사용, 설치 불필요)
#  - public/ 정적 파일 제공
#  - POST /api/recognize : 이미지 -> 재료 목록 (OpenRouter 비전 모델)
#  OpenRouter 키는 .env 에서 서버만 읽으며, 브라우저로 전달하지 않는다.
#  요청은 런스페이스에서 동시에 처리하므로, 인식이 오래 걸려도 화면은 멈추지 않는다.
param([int]$Port = 3000)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

# ---------- .env ----------
$envMap = @{}
$envPath = Join-Path $Root '.env'
if (-not (Test-Path -LiteralPath $envPath)) { throw ".env 파일이 없습니다. .env.example 을 복사해 키를 채우세요." }
Get-Content -LiteralPath $envPath -Encoding UTF8 | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $envMap[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
    }
}
if (-not $envMap['OPENROUTER_API_KEY']) { throw ".env 에 OPENROUTER_API_KEY 가 없습니다." }

# ---------- 설정 (요청 처리기와 공유) ----------
$Config = @{
    Port               = $Port
    PublicRoot         = [System.IO.Path]::GetFullPath((Join-Path $Root 'public'))
    Key                = $envMap['OPENROUTER_API_KEY']
    Base               = $(if ($envMap['OPENROUTER_BASE_URL']) { $envMap['OPENROUTER_BASE_URL'].TrimEnd('/') } else { 'https://openrouter.ai/api/v1' })
    VisionModel        = 'nvidia/nemotron-3.5-super-vl:free'   # 모델은 여기서만 교체
    MaxBodyBytes       = 6MB
    RateLimitPerMinute = 10
    DeadlineSec        = 85   # 재시도를 포함한 전체 제한. 화면의 제한(100초)보다 짧아야 한다.
    Hits               = New-Object System.Collections.ArrayList
}

# ---------- 요청 처리기 (요청마다 별도 런스페이스에서 실행) ----------
$Handler = {
    param($ctx, $cfg)
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Net.Http
    $req = $ctx.Request
    $res = $ctx.Response
    $Utf8 = New-Object System.Text.UTF8Encoding($false)
    $Mime = @{
        '.html' = 'text/html; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
        '.js' = 'application/javascript; charset=utf-8'; '.svg' = 'image/svg+xml'
        '.png' = 'image/png'; '.ico' = 'image/x-icon'; '.json' = 'application/json; charset=utf-8'
    }

    function Send-Bytes([int]$status, [string]$type, [byte[]]$bytes) {
        $res.StatusCode = $status
        $res.ContentType = $type
        $res.Headers['X-Content-Type-Options'] = 'nosniff'
        $res.Headers['Cache-Control'] = 'no-store'
        $res.ContentLength64 = $bytes.Length
        if ($req.HttpMethod -ne 'HEAD') { $res.OutputStream.Write($bytes, 0, $bytes.Length) }   # HEAD 는 본문 없음
        $res.Close()
    }
    function Send-Json([int]$status, $obj) {
        Send-Bytes $status 'application/json; charset=utf-8' ($Utf8.GetBytes(($obj | ConvertTo-Json -Depth 6 -Compress)))
    }
    function Send-Error([int]$status, [string]$code, [string]$message) {
        Send-Json $status @{ error = @{ code = $code; message = $message } }
    }

    # ---------- 레이트 리밋 (분당 N회) ----------
    function Test-RateLimit {
        [System.Threading.Monitor]::Enter($cfg.Hits.SyncRoot)
        try {
            $now = Get-Date
            while ($cfg.Hits.Count -gt 0 -and ($now - $cfg.Hits[0]).TotalSeconds -gt 60) { $cfg.Hits.RemoveAt(0) }
            if ($cfg.Hits.Count -ge $cfg.RateLimitPerMinute) { return $false }
            [void]$cfg.Hits.Add($now)
            return $true
        } finally { [System.Threading.Monitor]::Exit($cfg.Hits.SyncRoot) }
    }

    # ---------- 재료 인식 ----------
    $Prompt = @'
이 사진은 냉장고(또는 식재료)를 찍은 것입니다. 사진에 눈에 보이는 식재료와 음식만 한국어 이름으로 나열하세요.
규칙:
- 보이지 않는 것을 추측해서 만들지 마세요. 확실하지 않으면 포함하되 confidence를 낮게(0.5 미만) 주세요.
- 같은 재료는 한 번만 쓰세요. 이름은 짧은 일반명(예: 계란, 대파, 우유)으로 쓰세요.
- category는 채소, 과일, 육류, 해산물, 유제품/달걀, 음료, 소스/양념, 반찬/가공식품, 기타 중에서 고르세요.
- 설명 없이 아래 JSON 형식만 출력하세요.
{"ingredients":[{"name":"계란","category":"유제품/달걀","confidence":0.9}]}
'@

    # 업스트림 오류 코드 -> 화면에 보낼 응답. Retry 는 다시 시도할 가치가 있는지 여부.
    function Get-Failure([int]$code) {
        if ($code -eq 429) { return @{ Status = 429; Code = 'RATE_LIMIT'; Message = '무료 모델 사용 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.'; Retry = $true } }
        if ($code -in 401, 403) { return @{ Status = 502; Code = 'AUTH'; Message = 'API 키 인증에 실패했거나 요청이 거부되었습니다. .env 의 키를 확인하세요.'; Retry = $false } }
        if ($code -eq 402) { return @{ Status = 502; Code = 'QUOTA'; Message = 'OpenRouter 크레딧 또는 사용 한도를 확인하세요.'; Retry = $false } }
        if ($code -eq 404) { return @{ Status = 502; Code = 'MODEL'; Message = '모델을 사용할 수 없습니다. 모델 이름과 OpenRouter 설정을 확인하세요.'; Retry = $false } }
        if ($code -eq 408 -or $code -ge 500) { return @{ Status = 502; Code = 'UPSTREAM'; Message = '재료 인식 서비스가 일시적으로 불안정합니다. 잠시 후 다시 시도해 주세요.'; Retry = $true } }
        return @{ Status = 502; Code = 'UPSTREAM'; Message = "재료 인식 서비스가 요청을 거절했습니다. (오류 $code)"; Retry = $false }
    }
    $TimeoutFailure = @{ Status = 504; Code = 'TIMEOUT'; Message = '응답 시간이 초과되었습니다. 다시 시도해 주세요.'; Retry = $false }

    function ConvertTo-Ingredients([string]$content) {
        if (-not $content) { return $null }
        $t = $content -replace '(?s)```(?:json)?', ''
        $i = $t.IndexOf('{'); $j = $t.LastIndexOf('}')
        if ($i -lt 0 -or $j -le $i) { return $null }
        try { $obj = $t.Substring($i, $j - $i + 1) | ConvertFrom-Json } catch { return $null }
        if ($null -eq $obj.ingredients) { return $null }
        $seen = @{}; $out = New-Object System.Collections.Generic.List[object]
        foreach ($it in @($obj.ingredients)) {
            $name = ([string]$it.name -replace '\s+', ' ').Trim()
            if (-not $name -or $name.Length -gt 30) { continue }
            $key = $name.ToLowerInvariant()
            if ($seen.ContainsKey($key)) { continue }
            $seen[$key] = $true
            $conf = 0.7
            if ($null -ne $it.confidence) { try { $conf = [math]::Min(1.0, [math]::Max(0.0, [double]$it.confidence)) } catch {} }
            $cat = ([string]$it.category).Trim(); if ($cat.Length -gt 20) { $cat = $cat.Substring(0, 20) }
            if (-not $cat) { $cat = '기타' }
            $out.Add(@{ name = $name; category = $cat; confidence = [math]::Round($conf, 2) })
        }
        return , $out.ToArray()   # @($out) 은 PS 5.1 에서 "Argument types do not match" 예외 발생
    }

    # 업스트림을 한 번 호출한다. HttpClient 의 Timeout 은 응답 본문까지 포함한다.
    function Invoke-Attempt([string]$dataUri, [double]$timeoutSec) {
        $body = @{
            model = $cfg.VisionModel
            max_tokens = 3000   # 이 모델은 추론 토큰을 따로 소모하므로 넉넉히
            messages = @(@{ role = 'user'; content = @(
                @{ type = 'text'; text = $Prompt },
                @{ type = 'image_url'; image_url = @{ url = $dataUri } }
            ) })
        } | ConvertTo-Json -Depth 10 -Compress

        $client = New-Object System.Net.Http.HttpClient
        try {
            $client.Timeout = [TimeSpan]::FromSeconds($timeoutSec)
            $msg = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Post), "$($cfg.Base)/chat/completions"
            $msg.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue 'Bearer', $cfg.Key
            $msg.Content = New-Object System.Net.Http.StringContent $body, $Utf8, 'application/json'
            $r = $client.SendAsync($msg).GetAwaiter().GetResult()
            $status = [int]$r.StatusCode
            $text = $Utf8.GetString($r.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult())
        } finally { $client.Dispose() }

        if ($status -ge 400) {
            [Console]::WriteLine("[진단] 업스트림 HTTP $status")
            return @{ Failure = (Get-Failure $status) }
        }
        $resp = $text | ConvertFrom-Json
        # OpenRouter 는 200 응답 본문에 오류를 담아 보내기도 한다
        $err = $resp.error
        if (-not $err -and $resp.choices) { $err = $resp.choices[0].error }
        if ($err) {
            $code = 502
            try { $code = [int]$err.code } catch {}
            [Console]::WriteLine("[진단] 업스트림 본문 오류 code=$($err.code)")
            return @{ Failure = (Get-Failure $code) }
        }
        if (-not $resp.choices) {
            [Console]::WriteLine('[진단] 업스트림 응답에 choices 없음')
            return @{ Failure = (Get-Failure 502) }
        }
        $choice = $resp.choices[0]
        $list = ConvertTo-Ingredients ([string]$choice.message.content)
        if ($null -ne $list) { return @{ List = $list } }
        [Console]::WriteLine("[진단] 해석 실패 finish_reason=$($choice.finish_reason)")
        if ($choice.finish_reason -eq 'length') {
            return @{ Failure = @{ Status = 502; Code = 'TRUNCATED'; Message = '응답이 잘렸습니다. 다시 시도해 주세요.'; Retry = $true } }
        }
        return @{ Failure = @{ Status = 502; Code = 'PARSE_FAIL'; Message = '인식 결과를 해석하지 못했습니다. 다시 시도하거나 직접 입력해 주세요.'; Retry = $true } }
    }

    function Invoke-Recognize {
        # 다른 웹사이트가 이 API 를 부르지 못하게: 출처 확인 + JSON 만 허용(교차 출처는 preflight 에서 막힘)
        $origin = $req.Headers['Origin']
        if ($origin -and $origin -ne "http://localhost:$($cfg.Port)") { return Send-Error 403 'FORBIDDEN' '허용되지 않은 출처입니다.' }
        if (-not ([string]$req.ContentType).StartsWith('application/json', [StringComparison]::OrdinalIgnoreCase)) {
            return Send-Error 415 'BAD_REQUEST' 'application/json 요청만 지원합니다.'
        }
        if ($req.ContentLength64 -gt $cfg.MaxBodyBytes) { return Send-Error 413 'BAD_IMAGE' '이미지가 너무 큽니다.' }
        if (-not (Test-RateLimit)) { return Send-Error 429 'RATE_LIMIT' '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }
        $reader = New-Object System.IO.StreamReader($req.InputStream, $Utf8)
        $raw = $reader.ReadToEnd()
        try { $data = $raw | ConvertFrom-Json } catch { return Send-Error 400 'BAD_IMAGE' '요청 형식이 올바르지 않습니다.' }
        $img = [string]$data.image
        if (-not ($img -match '^data:image/(jpeg|png|webp);base64,') -or $img.Length -gt $cfg.MaxBodyBytes) {
            return Send-Error 400 'BAD_IMAGE' 'JPG, PNG, WEBP 이미지만 지원합니다.'
        }

        # try 안에서는 호출과 해석만 한다. 응답 전송 실패가 업스트림 재호출로 이어지지 않게.
        $deadline = (Get-Date).AddSeconds($cfg.DeadlineSec)
        $result = $null
        $failure = $TimeoutFailure
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            $remaining = ($deadline - (Get-Date)).TotalSeconds
            if ($remaining -lt 5) { break }
            try {
                $out = Invoke-Attempt $img $remaining
                if ($out.ContainsKey('List')) { $result = $out; break }
                $failure = $out.Failure
            } catch {
                $e = $_.Exception
                $timedOut = $false
                while ($e) { if ($e -is [System.OperationCanceledException]) { $timedOut = $true }; $e = $e.InnerException }
                [Console]::WriteLine("[진단] 시도 $attempt 예외: $($_.Exception.Message)")
                $failure = if ($timedOut) { $TimeoutFailure } else { Get-Failure 502 }
            }
            if (-not $failure.Retry) { break }
            if ($attempt -lt 2) { Start-Sleep -Seconds 2 }
        }
        if ($result) { return Send-Json 200 @{ ingredients = $result.List } }
        return Send-Error $failure.Status $failure.Code $failure.Message
    }

    # ---------- 정적 파일 ----------
    function Send-Static([string]$path) {
        if ($path -eq '/') { $path = '/index.html' }
        $rel = [Uri]::UnescapeDataString($path).TrimStart('/').Replace('/', '\')
        $full = [System.IO.Path]::GetFullPath((Join-Path $cfg.PublicRoot $rel))
        if (-not $full.StartsWith($cfg.PublicRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $full -PathType Leaf)) {
            return Send-Error 404 'NOT_FOUND' '찾을 수 없습니다.'
        }
        $type = $Mime[[System.IO.Path]::GetExtension($full).ToLowerInvariant()]
        if (-not $type) { $type = 'application/octet-stream' }
        Send-Bytes 200 $type ([System.IO.File]::ReadAllBytes($full))
    }

    try {
        $p = $req.Url.AbsolutePath
        # HttpListener 의 localhost prefix 는 Host 헤더만 보므로, 다른 PC 의 접속은 직접 막는다
        if (-not $req.IsLocal) { Send-Error 403 'FORBIDDEN' '이 PC에서만 접속할 수 있습니다.' }
        elseif ($req.HttpMethod -eq 'POST' -and $p -eq '/api/recognize') { Invoke-Recognize }
        elseif ($req.HttpMethod -in 'GET', 'HEAD' -and -not $p.StartsWith('/api/')) { Send-Static $p }
        else { Send-Error 404 'NOT_FOUND' '찾을 수 없습니다.' }
    } catch {
        [Console]::WriteLine("[오류] $($req.HttpMethod) $($req.Url.AbsolutePath): $($_.Exception.Message)")
        try { Send-Error 500 'SERVER_ERROR' '서버 오류가 발생했습니다.' } catch { try { $res.Abort() } catch {} }
    }
    [Console]::WriteLine(("{0} {1} {2} -> {3}" -f (Get-Date -Format 'HH:mm:ss'), $req.HttpMethod, $req.Url.AbsolutePath, $(try { $res.StatusCode } catch { '-' })))
}

# ---------- 서버 루프 ----------
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
$pool = [runspacefactory]::CreateRunspacePool(1, 8)
$pool.Open()
$jobs = New-Object System.Collections.ArrayList
Write-Output "냉장고 셰프 서버 실행 중: http://localhost:$Port/  (종료: Ctrl+C)"
try {
    $pending = $listener.GetContextAsync()
    while ($listener.IsListening) {
        # 짧게 기다리며 반복해야 Ctrl+C 가 바로 동작한다
        if ($pending.Wait(300)) {
            $ctx = $pending.Result
            $pending = $listener.GetContextAsync()
            $ps = [powershell]::Create()
            $ps.RunspacePool = $pool
            [void]$ps.AddScript($Handler.ToString()).AddArgument($ctx).AddArgument($Config)
            [void]$jobs.Add(@{ PS = $ps; Async = $ps.BeginInvoke() })
        }
        for ($i = $jobs.Count - 1; $i -ge 0; $i--) {
            if (-not $jobs[$i].Async.IsCompleted) { continue }
            try { [void]$jobs[$i].PS.EndInvoke($jobs[$i].Async) } catch { Write-Output "[오류] $($_.Exception.Message)" }
            $jobs[$i].PS.Dispose()
            $jobs.RemoveAt($i)
        }
    }
} finally {
    $listener.Stop()
    $pool.Close()
}
