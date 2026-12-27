<#
.SYNOPSIS
  Staging proba rotacije i opoziva kljuca za potpis (Admin API, NAS staging).

.DESCRIPTION
  [Centralni Admin - chat 2] Staging proba rotacije kljuca

  Vodi vlasnika kroz: stanje pre, rotaciju, proveru /v1/keys, prijem novog skupa na gatewayu,
  opoziv starog kljuca i proveru da licenca instalacije stize pod novim kljucem.
  Prati kontrolnu listu docs/staging-key-drill.md (ista numeracija koraka).

  Pravila koja skripta sama sprovodi:
  - Radi samo protiv adrese iz -AllowedHosts (podrazumevano 192.168.1.199 i localhost).
    Odbija svaku adresu koja sadrzi ald1n.com, bez obzira na -AllowedHosts.
  - Nikad ne pise lozinku, token ni TOTP u fajl ili log; sve vrednosti tajni se maskiraju u ispisu.
    Lozinka i TOTP se citaju preko Read-Host -AsSecureString (ili -LoginTotp tipa SecureString).
  - Pre rotacije i pre opoziva trazi potvrdu (y/N). Nista ne brise (jedini upis su rotacija i opoziv kljuca,
    jer to je svrha probe; na kraju se zatvara samo sopstvena sesija operatera).
  - -DryRun (ili -WhatIf) ispisuje korake bez ijednog HTTP poziva i bez trazenja tajni.

  Skripta nikad ne potpisuje zahteve instalacije. Licencu instalacije cita kao operater
  (GET /admin/v1/installations/:id), a novu reviziju pod novim kljucem pravi sam gateway
  (heartbeat i GET /v1/license, popravka AP #166) ili worker (outbox).

.PARAMETER BaseUrl
  Adresa admin-api na stagingu, npr. http://192.168.1.199:4100 (samo adresa i port, bez putanje).

.PARAMETER OperatorEmail
  Email operatera sa dozvolom key.rotate (owner).

.PARAMETER AllowedHosts
  Izricita lista dozvoljenih staging adresa. Podrazumevano 192.168.1.199 i localhost.

.PARAMETER InstallationId
  UUID test instalacije cija se licenca prati (neobavezno). Ime mora poceti sa Test/TEST.
  Bez toga koraci 7 i 8 su UNVERIFIED.

.PARAMETER DryRun
  Ispisuje korake i rute, nema HTTP poziva, ne traga za tajnama.

.PARAMETER LoginTotp
  SecureString sa TOTP kodom za prijavu (neobavezno; inace se trazi preko Read-Host).

.PARAMETER PollTimeoutSec
  Najduze cekanje na novu reviziju licence posle opoziva (podrazumevano 180, najvise 900).

.PARAMETER PollIntervalSec
  Razmak ispitivanja (podrazumevano 5, najmanje 2).

.EXAMPLE
  .\staging-key-drill.ps1 -BaseUrl http://192.168.1.199:4100 -OperatorEmail owner@example.com -DryRun

.EXAMPLE
  .\staging-key-drill.ps1 -BaseUrl http://192.168.1.199:4100 -OperatorEmail owner@example.com -InstallationId 7657bc2d-4e2f-4c65-a724-f4410fde8c63
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$BaseUrl,
  [Parameter(Mandatory = $true)][string]$OperatorEmail,
  [string[]]$AllowedHosts = @('192.168.1.199', 'localhost'),
  [string]$InstallationId,
  [switch]$DryRun,
  [securestring]$LoginTotp,
  [int]$PollTimeoutSec = 180,
  [int]$PollIntervalSec = 5
)

$ErrorActionPreference = 'Stop'
$script:Title = '[Centralni Admin - chat 2] Staging proba rotacije kljuca'
$script:IsDry = ($DryRun.IsPresent -or $WhatIfPreference)
$script:Token = $null
$script:Base = $null
$script:Secrets = New-Object System.Collections.ArrayList
$script:Results = New-Object System.Collections.ArrayList
$script:ExitAbort = 3

try { $Host.UI.RawUI.WindowTitle = $script:Title } catch { }

# ---------- ispis i maskiranje ----------

function Add-Secret([string]$Value) {
  if ($Value -and $Value.Length -ge 4) { [void]$script:Secrets.Add($Value) }
}

function Hide-Secrets([string]$Text) {
  if ($null -eq $Text) { return '' }
  foreach ($s in $script:Secrets) { $Text = $Text.Replace($s, '***') }
  $Text = [regex]::Replace($Text, '(?i)(bearer\s+)\S+', '$1***')
  $Text = [regex]::Replace($Text, '(?i)("?(token|password|totp|secret)"?\s*[:=]\s*"?)[^",\s}]+', '$1***')
  return $Text
}

function Say([string]$Text) { Write-Host (Hide-Secrets $Text) }

function Say-Step([string]$Id, [string]$Title) {
  Write-Host ''
  Say ('=== KORAK {0}: {1}' -f $Id, $Title)
}

function Add-Result([string]$Step, [string]$Status, [string]$Detail) {
  [void]$script:Results.Add([pscustomobject]@{ Step = $Step; Status = $Status; Detail = (Hide-Secrets $Detail) })
  Say ('   -> {0}: {1}{2}' -f $Step, $Status, $(if ($Detail) { ' (' + $Detail + ')' } else { '' }))
}

function Stop-Drill([string]$Message) {
  throw (New-Object System.OperationCanceledException($Message))
}

# ---------- ulaz ----------

function ConvertTo-PlainOnce([securestring]$Secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Confirm-Step([string]$Question) {
  if ($script:IsDry) { Say ('   [DRYRUN] pitao bih (y/N): ' + $Question); return $true }
  $answer = Read-Host ('   ' + $Question + ' (y/N)')
  return ($answer -match '^[yY]$')
}

function Read-TotpCode([string]$Label) {
  if ($script:IsDry) { Say ('   [DRYRUN] trazio bih TOTP kod: ' + $Label); return $null }
  Write-Host ('   ' + $Label)
  $code = Read-Host '   TOTP kod (6 cifara, unos se ne prikazuje)' -AsSecureString
  $plain = ConvertTo-PlainOnce $code
  $ok = ($plain -match '^\d{6}$')
  if ($ok) { Add-Secret $plain }
  $plain = $null
  if (-not $ok) { Stop-Drill 'TOTP kod mora imati tacno 6 cifara.' }
  return $code
}

# ---------- cuvar adrese ----------

function Test-StagingTarget([string]$Url, [string[]]$Allowed) {
  if ($Url -match '(?i)ald1n\.com') { return 'BaseUrl sadrzi ald1n.com (produkcija): odbijeno.' }
  foreach ($a in $Allowed) {
    if ($a -match '(?i)ald1n\.com') { return 'AllowedHosts sadrzi ald1n.com (produkcija): odbijeno.' }
    if ($a -notmatch '^[A-Za-z0-9.\-]+$') { return ('AllowedHosts: "{0}" nije jedna tacna adresa (bez zvezdica, portova i putanja).' -f $a) }
  }
  $u = $null
  if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$u)) { return 'BaseUrl nije ispravan URL.' }
  if ($u.Scheme -ne 'http' -and $u.Scheme -ne 'https') { return 'BaseUrl mora biti http ili https.' }
  if ($u.UserInfo) { return 'BaseUrl ne sme sadrzati korisnika ili lozinku.' }
  if (($u.AbsolutePath -ne '/') -or $u.Query -or $u.Fragment) { return 'BaseUrl mora biti samo adresa i port, bez putanje i upita.' }
  $hostName = $u.Host.TrimEnd('.').ToLowerInvariant()
  $found = $false
  foreach ($a in $Allowed) { if ($hostName -ceq $a.TrimEnd('.').ToLowerInvariant()) { $found = $true } }
  if (-not $found) { return ('Adresa "{0}" nije u AllowedHosts ({1}): odbijeno.' -f $hostName, ($Allowed -join ', ')) }
  return $null
}

# ---------- HTTP ----------

function Invoke-Api {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Path,
    [object]$Body,
    [securestring]$Totp,
    [switch]$NoAuth,
    [int[]]$Expect = @(200)
  )
  if ($script:IsDry) { throw 'Interna greska: HTTP poziv u DryRun rezimu.' }
  $headers = @{ Accept = 'application/json' }
  if ((-not $NoAuth) -and $script:Token) { $headers['Authorization'] = 'Bearer ' + $script:Token }
  if ($Totp) { $headers['X-TOTP'] = (ConvertTo-PlainOnce $Totp) }
  $req = @{
    Uri = ($script:Base + $Path); Method = $Method; Headers = $headers
    UseBasicParsing = $true; TimeoutSec = 20; MaximumRedirection = 0
  }
  if ($null -ne $Body) { $req['Body'] = ($Body | ConvertTo-Json -Compress); $req['ContentType'] = 'application/json' }
  $status = 0
  $text = ''
  try {
    $r = Invoke-WebRequest @req
    $status = [int]$r.StatusCode
    $text = [string]$r.Content
  } catch {
    $ex = $_.Exception
    if ($ex.Response) { try { $status = [int]$ex.Response.StatusCode } catch { } }
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $text = [string]$_.ErrorDetails.Message }
    elseif ($ex.Response) {
      try {
        $reader = New-Object System.IO.StreamReader($ex.Response.GetResponseStream())
        $text = $reader.ReadToEnd()
      } catch { }
    }
    if ($status -eq 0) { $text = '' }
  } finally {
    $headers.Remove('X-TOTP')
    $headers.Remove('Authorization')
  }
  $json = $null
  if ($text) { try { $json = $text | ConvertFrom-Json } catch { $json = $null } }
  $code = $null
  if ($json -and ($json.PSObject.Properties.Name -contains 'code')) { $code = [string]$json.code }
  $summary = if ($status -eq 0) { 'nema odgovora (mrezna greska)' } else { 'HTTP ' + $status + $(if ($code) { ' ' + $code } else { '' }) }
  return [pscustomobject]@{ Status = $status; Json = $json; Code = $code; Ok = ($Expect -contains $status); Summary = $summary }
}

# ---------- citanje stanja ----------

function Get-PublicKeys {
  $r = Invoke-Api -Method GET -Path '/v1/keys' -NoAuth
  if (-not $r.Ok -or -not $r.Json -or -not $r.Json.payload) { return $null }
  return [pscustomobject]@{ IssuedAt = [string]$r.Json.payload.issued_at; Keys = @($r.Json.payload.keys) }
}

function Get-OpenKeyIds($Pub) {
  return @($Pub.Keys | Where-Object { $null -eq $_.active_until } | ForEach-Object { [string]$_.key_id })
}

function Get-AdminKeys {
  $r = Invoke-Api -Method GET -Path '/admin/v1/keys'
  if (-not $r.Ok -or -not $r.Json) { return $r }
  return $r
}

function Get-Dashboard {
  $r = Invoke-Api -Method GET -Path '/admin/v1/dashboard'
  if (-not $r.Ok -or -not $r.Json) { return $null }
  return $r.Json
}

function Get-InstallationInfo([string]$Id) {
  $r = Invoke-Api -Method GET -Path ('/admin/v1/installations/' + $Id)
  if (-not $r.Ok -or -not $r.Json) { return $r }
  $newest = $null
  if ($r.Json.licenses -and @($r.Json.licenses).Count -gt 0) { $newest = @($r.Json.licenses)[0] }
  return [pscustomobject]@{
    Ok = $true; Name = [string]$r.Json.name; Status = [string]$r.Json.status
    Revision = $r.Json.latestRevision
    KeyId = $(if ($newest) { [string]$newest.keyId } else { $null })
    IssuedAt = $(if ($newest) { [string]$newest.lastSignedAt } else { $null })
    LastHeartbeatAt = [string]$r.Json.lastHeartbeatAt
  }
}

function Say-Dashboard($Dash) {
  if (-not $Dash) { Say '   dashboard: nije procitan'; return }
  Say ('   dashboard: outbox pending={0} stuck={1}, activeKeyId={2}' -f $Dash.outbox.pending, $Dash.outbox.stuck, $Dash.keys.activeKeyId)
}

function Say-Installation($Info, [string]$Label) {
  if ($Info -and $Info.Ok -and $Info.Name) {
    Say ('   {0}: "{1}" status={2}, revizija={3}, kljuc licence={4}, poslednji heartbeat={5}' -f $Label, $Info.Name, $Info.Status, $Info.Revision, $Info.KeyId, $Info.LastHeartbeatAt)
  } else { Say ('   {0}: nije procitano' -f $Label) }
}

function Refresh-Session {
  $r = Invoke-Api -Method POST -Path '/admin/v1/auth/refresh'
  if (-not $r.Ok -or -not $r.Json -or -not $r.Json.token) { return $false }
  $script:Token = [string]$r.Json.token
  Add-Secret $script:Token
  return $true
}

# ---------- plan (DryRun i uvod) ----------

function Show-Plan {
  Say 'Plan (isti redosled kao docs/staging-key-drill.md):'
  Say '  0  Prijava operatera:        POST /admin/v1/auth/login            (lozinka + TOTP #1, unos se ne prikazuje)'
  Say '  1  Stanje pre:               GET  /v1/keys, /admin/v1/keys, /admin/v1/dashboard, /admin/v1/installations/:id'
  Say '  2  Backup i pin:             potvrda vlasnika (y/N), bez poziva'
  Say '  3  Rotacija:                 POST /admin/v1/keys/rotate           (potvrda y/N, TOTP #2)'
  Say '  4  Provera /v1/keys:         GET  /v1/keys, /admin/v1/keys        (dva kljuca, stari sa datumom)'
  Say '  5  Gateway prihvata skup:    potvrda vlasnika iz loga gatewaya (y/N)'
  Say '  6  Opoziv starog kljuca:     POST /admin/v1/keys/<KEY_A>/revoke   (potvrda y/N, TOTP #3, sledeci 30 s kod)'
  Say '  7  Nova revizija licence:    GET  /admin/v1/installations/:id, /admin/v1/dashboard (ispitivanje do roka)'
  Say '  8  Stara licenca odbijena:   potvrda vlasnika iz loga gatewaya (y/N)'
  Say '  9  Povratak i zavrsno stanje: GET /v1/keys, /admin/v1/dashboard; POST /admin/v1/auth/logout (samo sopstvena sesija)'
}

# ---------- glavni tok ----------

function Invoke-Drill {
  Write-Host $script:Title
  Say ('Datum: {0}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
  Say ('BaseUrl: {0}   Operater: {1}   Rezim: {2}' -f $BaseUrl, $OperatorEmail, $(if ($script:IsDry) { 'DRYRUN (nema HTTP poziva)' } else { 'IZVRSAVANJE' }))

  # Ulazne provere (rade i u DryRun): bez njih nista ne pocinje.
  $problem = Test-StagingTarget -Url $BaseUrl -Allowed $AllowedHosts
  if ($problem) { Say ('ODBIJENO: ' + $problem); return 2 }
  $script:Base = $BaseUrl.TrimEnd('/')
  if ($OperatorEmail -notmatch '^[^@\s]+@[^@\s]+$') { Say 'ODBIJENO: OperatorEmail nije ispravan.'; return 2 }
  if ($InstallationId -and $InstallationId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { Say 'ODBIJENO: InstallationId nije UUID.'; return 2 }
  if ($PollTimeoutSec -lt 10 -or $PollTimeoutSec -gt 900) { Say 'ODBIJENO: PollTimeoutSec mora biti 10 do 900.'; return 2 }
  if ($PollIntervalSec -lt 2) { Say 'ODBIJENO: PollIntervalSec mora biti najmanje 2.'; return 2 }
  Say ('Adresa je u listi dozvoljenih staging adresa: {0}' -f ($AllowedHosts -join ', '))
  Show-Plan
  if ($script:IsDry) { Say ''; Say '[DRYRUN] Kraj. Nijedan HTTP poziv nije poslat, nijedna tajna nije trazena.'; return 0 }

  Say ''
  Say 'Ovo je STAGING proba. Rotacija i opoziv kljuca nemaju povratak (docs/staging-key-drill.md, korak 9).'
  if (-not (Confirm-Step 'Pocinjem prijavu i citanje stanja (jos nista se ne menja). Nastaviti?')) { Stop-Drill 'Vlasnik je prekinuo pre prijave.' }

  # --- 0: prijava
  Say-Step '0' 'Prijava operatera'
  $password = Read-Host ('   Lozinka za ' + $OperatorEmail + ' (unos se ne prikazuje)') -AsSecureString
  $loginCode = $LoginTotp
  if (-not $loginCode) { $loginCode = Read-TotpCode 'TOTP #1 (za prijavu)' } else { Add-Secret (ConvertTo-PlainOnce $loginCode) }
  $plainPassword = ConvertTo-PlainOnce $password
  Add-Secret $plainPassword
  $totpPlain = ConvertTo-PlainOnce $loginCode
  $login = Invoke-Api -Method POST -Path '/admin/v1/auth/login' -NoAuth -Body @{ email = $OperatorEmail; password = $plainPassword; totp = $totpPlain }
  $plainPassword = $null; $totpPlain = $null; $password = $null; $loginCode = $null
  if (-not $login.Ok -or -not $login.Json -or -not $login.Json.token) { Add-Result '0 prijava' 'FAIL' $login.Summary; return 1 }
  $script:Token = [string]$login.Json.token
  Add-Secret $script:Token
  Add-Result '0 prijava' 'PASS' 'sesija otvorena (token maskiran)'

  # --- 1: stanje pre
  Say-Step '1' 'Stanje pre'
  $pubBefore = Get-PublicKeys
  $adminBefore = Get-AdminKeys
  $dashBefore = Get-Dashboard
  if (-not $pubBefore) { Add-Result '1 stanje pre' 'FAIL' 'GET /v1/keys nije vratio skup'; return 1 }
  if (-not $adminBefore.Ok) { Add-Result '1 stanje pre' 'FAIL' ('GET /admin/v1/keys: ' + $adminBefore.Summary + ' (treba dozvola key.rotate)'); return 1 }
  $openBefore = @(Get-OpenKeyIds $pubBefore)
  Say ('   javni skup: issued_at={0}, kljuceva={1}, otvorenih={2}' -f $pubBefore.IssuedAt, $pubBefore.Keys.Count, ($openBefore -join ','))
  Say-Dashboard $dashBefore
  if ($openBefore.Count -ne 1) { Add-Result '1 stanje pre' 'FAIL' ('ocekivan tacno jedan otvoren kljuc, nadjeno ' + $openBefore.Count); return 1 }
  $keyA = $openBefore[0]
  if ($keyA -notmatch '^[A-Za-z0-9_\-]{3,80}$') { Add-Result '1 stanje pre' 'FAIL' 'KEY_A ima neocekivan oblik'; return 1 }
  if (-not $dashBefore) { Add-Result '1 stanje pre' 'UNVERIFIED' 'dashboard se ne cita; outbox nije proveren' }
  elseif ([int]$dashBefore.outbox.stuck -ne 0) { Add-Result '1 stanje pre' 'FAIL' ('outbox.stuck=' + $dashBefore.outbox.stuck + ', prvo to resiti'); return 1 }
  Say ('   KEY_A (aktivan sada) = {0}' -f $keyA)
  $trackInstallation = $false
  if ($InstallationId) {
    $infoBefore = Get-InstallationInfo $InstallationId
    Say-Installation $infoBefore 'instalacija pre'
    if (-not $infoBefore.Ok -or -not $infoBefore.Name) { Add-Result '1 instalacija' 'FAIL' 'instalacija nije procitana'; return 1 }
    if ($infoBefore.Name -notmatch '(?i)^test([-_ ]|$)') { Add-Result '1 instalacija' 'FAIL' 'ime ne pocinje sa Test: ne pratim je (Gateway i Recepcija se ne diraju)'; return 1 }
    if ($infoBefore.Status -ne 'active') { Add-Result '1 instalacija' 'FAIL' ('status je ' + $infoBefore.Status + ', treba active'); return 1 }
    $trackInstallation = $true
    Say ('   KEY_A treba da bude i kljuc licence instalacije: {0}' -f $(if ($infoBefore.KeyId -eq $keyA) { 'da' } else { 'NE (' + $infoBefore.KeyId + ')' }))
  } else { Say '   InstallationId nije dat: koraci 7 i 8 ce biti UNVERIFIED.' }
  Add-Result '1 stanje pre' 'PASS' ('KEY_A=' + $keyA)

  # --- 2: backup i pin
  Say-Step '2' 'Backup i pin gatewaya (potvrda vlasnika)'
  Say '   Rotacija stvara novi privatni kljuc koji posle postoji samo na NAS-u. Backup (baza + keys) mora biti svez PRE probe.'
  Say '   Pin gatewaya (CENTRAL_ADMIN_ROOT_KEYSET) mora biti goli oblik {issued_at, keys}, ne potpisana omotnica.'
  if (-not (Confirm-Step 'Svez backup je napravljen i pin gatewaya je goli oblik. Nastaviti na rotaciju?')) { Add-Result '2 backup i pin' 'ABORT' 'vlasnik nije potvrdio'; Stop-Drill 'Vlasnik nije potvrdio backup i pin.' }
  Add-Result '2 backup i pin' 'PASS' 'potvrdio vlasnik (nije proverljivo skriptom)'

  # --- 3: rotacija
  Say-Step '3' 'Rotacija'
  Say ('   Radim: POST /admin/v1/keys/rotate  (KEY_A={0} prelazi u retiring, nastaje KEY_B)' -f $keyA)
  if (-not (Confirm-Step 'ROTIRATI kljuc na stagingu sada?')) { Add-Result '3 rotacija' 'ABORT' 'vlasnik nije potvrdio'; Stop-Drill 'Vlasnik je odustao pre rotacije.' }
  if (-not (Refresh-Session)) { Add-Result '3 rotacija' 'FAIL' 'sesija je istekla, pokreni ponovo'; return 1 }
  $rotCode = Read-TotpCode 'TOTP #2 (rotacija): svez kod, razlicit od onog za prijavu'
  $t0 = [Diagnostics.Stopwatch]::StartNew()
  $rot = Invoke-Api -Method POST -Path '/admin/v1/keys/rotate' -Totp $rotCode -Expect @(201)
  $rotCode = $null
  if (-not $rot.Ok -or -not $rot.Json -or -not $rot.Json.newKeyId) { Add-Result '3 rotacija' 'FAIL' ($rot.Summary + ' (nista nije promenjeno ako nije 201)'); return 1 }
  $keyB = [string]$rot.Json.newKeyId
  Add-Result '3 rotacija' 'PASS' ('KEY_B=' + $keyB)

  # --- 4: provera /v1/keys
  Say-Step '4' 'Provera /v1/keys posle rotacije'
  $pubAfter = Get-PublicKeys
  $adminAfter = Get-AdminKeys
  if (-not $pubAfter) { Add-Result '4 /v1/keys' 'FAIL' 'javni skup se ne cita'; return 1 }
  $openAfter = @(Get-OpenKeyIds $pubAfter)
  $aRow = @($pubAfter.Keys | Where-Object { [string]$_.key_id -eq $keyA })
  $newer = ([datetime]$pubAfter.IssuedAt) -gt ([datetime]$pubBefore.IssuedAt)
  Say ('   issued_at {0} -> {1}; kljuceva={2}; otvoreni={3}' -f $pubBefore.IssuedAt, $pubAfter.IssuedAt, $pubAfter.Keys.Count, ($openAfter -join ','))
  $okShape = ($openAfter.Count -eq 1 -and $openAfter[0] -eq $keyB -and $aRow.Count -eq 1 -and $null -ne $aRow[0].active_until -and $newer)
  $adminKeyRows = @()
  if ($adminAfter.Ok -and $adminAfter.Json) { $adminKeyRows = @($adminAfter.Json.keys) }
  $aAdmin = @($adminKeyRows | Where-Object { [string]$_.keyId -eq $keyA })
  $bAdmin = @($adminKeyRows | Where-Object { [string]$_.keyId -eq $keyB })
  if ($aAdmin.Count -eq 1 -and $bAdmin.Count -eq 1) { Say ('   admin: KEY_A status={0}, KEY_B status={1}' -f $aAdmin[0].status, $bAdmin[0].status) }
  $okAdmin = ($aAdmin.Count -eq 1 -and $bAdmin.Count -eq 1 -and $aAdmin[0].status -eq 'retiring' -and $bAdmin[0].status -eq 'active')
  if ($okShape -and $okAdmin) { Add-Result '4 /v1/keys' 'PASS' ('{0}s od rotacije: KEY_B otvoren, KEY_A retiring sa datumom' -f [math]::Round($t0.Elapsed.TotalSeconds, 1)) }
  else { Add-Result '4 /v1/keys' 'FAIL' 'skup ne izgleda kako treba (ne opozivati dalje)'; return 1 }

  # --- 5: gateway prihvata novi set
  Say-Step '5' 'Gateway prihvata novi skup (potvrda vlasnika iz loga)'
  Say ('   Gateway nista ne dobija "na silu": prvi sledeci zahtev sa licencom daje nepoznat kljuc ili nov skup, pa on sam hoda lanac GET /v1/keys?since=.')
  Say ('   U logu pos-site-gateway-test trazi da je prihvatio skup sa KEY_B ({0}) i da nije prijavio gresku o kljucu.' -f $keyB)
  Say ('   Za hotel hub isto, ako je na stagingu. Od rotacije je proslo {0} s.' -f [math]::Round($t0.Elapsed.TotalSeconds, 0))
  $gwOk = Confirm-Step 'Gateway je prihvatio novi skup (KEY_B poveren)?'
  if ($gwOk) { Add-Result '5 gateway prihvata skup' 'PASS' 'potvrdio vlasnik iz loga' }
  else { Add-Result '5 gateway prihvata skup' 'UNVERIFIED' 'vlasnik nije potvrdio; opoziv se ne preporucuje' }

  # --- 6: opoziv starog kljuca
  Say-Step '6' 'Opoziv starog kljuca'
  Say ('   Radim: POST /admin/v1/keys/{0}/revoke  (KEY_A izlazi iz objavljenog skupa; licence potpisane njime prestaju da vaze dok ne stigne nova)' -f $keyA)
  if (-not $gwOk) { Say '   UPOZORENJE: korak 5 nije potvrden. Opoziv bez prihvacenog novog skupa moze zakljucati gateway.' }
  if (-not (Confirm-Step ('OPOZVATI stari kljuc ' + $keyA + ' na stagingu sada?'))) { Add-Result '6 opoziv' 'ABORT' 'vlasnik nije potvrdio; rotacija ostaje uradjena'; Stop-Drill 'Vlasnik je odustao pre opoziva.' }
  if (-not (Refresh-Session)) { Add-Result '6 opoziv' 'FAIL' 'sesija je istekla; opozovi iz admin-weba'; return 1 }
  $revCode = Read-TotpCode 'TOTP #3 (opoziv): sacekaj SLEDECI 30-sekundni kod, isti kod se ne moze iskoristiti dvaput'
  $t1 = [Diagnostics.Stopwatch]::StartNew()
  $rev = Invoke-Api -Method POST -Path ('/admin/v1/keys/' + [uri]::EscapeDataString($keyA) + '/revoke') -Totp $revCode -Expect @(200)
  $revCode = $null
  if (-not $rev.Ok -or -not $rev.Json) { Add-Result '6 opoziv' 'FAIL' $rev.Summary; return 1 }
  Say ('   odgovor: status={0}, alreadyRetired={1}' -f $rev.Json.status, $rev.Json.alreadyRetired)
  $pubRev = Get-PublicKeys
  if (-not $pubRev) { Add-Result '6 opoziv' 'FAIL' 'javni skup se ne cita posle opoziva'; return 1 }
  $stillThere = @($pubRev.Keys | Where-Object { [string]$_.key_id -eq $keyA }).Count
  $openRev = @(Get-OpenKeyIds $pubRev)
  if ($rev.Json.status -eq 'retired' -and $stillThere -eq 0 -and $openRev.Count -eq 1 -and $openRev[0] -eq $keyB) { Add-Result '6 opoziv' 'PASS' ('KEY_A nije vise u /v1/keys, ostaje KEY_B (poziv trajao ' + [math]::Round($t1.Elapsed.TotalSeconds, 1) + ' s)') }
  else { Add-Result '6 opoziv' 'FAIL' ('skup posle opoziva nije ocekivan (KEY_A jos prisutan=' + $stillThere + ')'); return 1 }

  # --- 7: nova revizija licence pod novim kljucem
  Say-Step '7' 'GET /v1/license i heartbeat daju novu reviziju pod KEY_B'
  if (-not $trackInstallation) {
    Add-Result '7 nova revizija' 'UNVERIFIED' 'InstallationId nije dat'
  } else {
    Say ('   Cekam do {0} s (razmak {1} s) da instalacija dobije licencu potpisanu sa KEY_B.' -f $PollTimeoutSec, $PollIntervalSec)
    Say '   Novu reviziju pravi gateway (heartbeat ili GET /v1/license, popravka AP #166) ili worker preko outbox-a.'
    $deadline = (Get-Date).AddSeconds($PollTimeoutSec)
    $seen = $null
    $revisionBefore = $infoBefore.Revision
    [void](Refresh-Session)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds $PollIntervalSec
      $cur = Get-InstallationInfo $InstallationId
      if ($cur -and $cur.Ok -and $cur.KeyId -eq $keyB) { $seen = $cur; break }
    }
    $dashAfter = Get-Dashboard
    Say-Dashboard $dashAfter
    if ($seen) {
      $moved = ($null -ne $revisionBefore -and $null -ne $seen.Revision -and [int]$seen.Revision -gt [int]$revisionBefore)
      Say-Installation $seen 'instalacija posle'
      Add-Result '7 nova revizija' $(if ($moved) { 'PASS' } else { 'FAIL' }) ('{0}s od opoziva; revizija {1} -> {2}, kljuc {3}' -f [math]::Round($t1.Elapsed.TotalSeconds, 1), $revisionBefore, $seen.Revision, $seen.KeyId)
    } else {
      Add-Result '7 nova revizija' 'FAIL' ('licenca nije presla na KEY_B za ' + $PollTimeoutSec + ' s (proveri worker, outbox pending i da gateway salje heartbeat)')
    }
  }

  # --- 8: gateway odbija staru licencu
  Say-Step '8' 'Gateway odbija staru licencu (potvrda vlasnika iz loga)'
  Say ('   Licenca potpisana sa KEY_A ({0}) vise ne sme da prodje, a nova (KEY_B) mora.' -f $keyA)
  Say '   Ako gateway jos drzi staru licencu: u logu ocekuj odbijanje zbog nepoznatog kljuca, pa prelazak na novu reviziju.'
  Say '   Posle prelaska licence gateway mora biti u normalnom stanju. Ne diraj Gateway i Recepciju.'
  $rejOk = Confirm-Step 'Gateway je odbio staru licencu i radi sa novom (KEY_B)?'
  if ($rejOk) { Add-Result '8 stara licenca odbijena' 'PASS' 'potvrdio vlasnik iz loga' } else { Add-Result '8 stara licenca odbijena' 'UNVERIFIED' 'vlasnik nije potvrdio' }

  # --- 9: povratak i zavrsno stanje
  Say-Step '9' 'Povratak i zavrsno stanje'
  Say '   Rotacija i opoziv nemaju "nazad". Povratak je samo restore baze i keys iz backupa napravljenog u koraku 2 (odluka vlasnika).'
  $pubEnd = Get-PublicKeys
  $dashEnd = Get-Dashboard
  Say-Dashboard $dashEnd
  if ($pubEnd) { Say ('   javni skup: issued_at={0}, kljuceva={1}, otvoreni={2}' -f $pubEnd.IssuedAt, $pubEnd.Keys.Count, ((Get-OpenKeyIds $pubEnd) -join ',')) }
  Say '   Odmah posle probe: backup i restore-test-keys.sh sa EXPECTED_KEY_ID=KEY_B (docs/staging-key-drill.md, korak 9).'
  if ($dashEnd -and [int]$dashEnd.outbox.stuck -ne 0) { Add-Result '9 zavrsno stanje' 'FAIL' ('outbox.stuck=' + $dashEnd.outbox.stuck) }
  elseif (-not $dashEnd) { Add-Result '9 zavrsno stanje' 'UNVERIFIED' 'dashboard se ne cita' }
  else { Add-Result '9 zavrsno stanje' 'PASS' ('outbox pending=' + $dashEnd.outbox.pending + ', stuck=0') }
  return 0
}

# ---------- pokretanje ----------

$exitCode = 1
try {
  $exitCode = @(Invoke-Drill)[-1]
} catch [System.OperationCanceledException] {
  Say ('PREKINUTO: ' + $_.Exception.Message)
  $exitCode = $script:ExitAbort
} catch {
  Say ('GRESKA: ' + $_.Exception.Message)
  $exitCode = 1
} finally {
  if ($script:Token -and -not $script:IsDry) {
    try { [void](Invoke-Api -Method POST -Path '/admin/v1/auth/logout' -Expect @(204)); Say 'Sesija operatera zatvorena (logout).' } catch { Say 'Logout nije uspeo; sesija istice sama.' }
    $script:Token = $null
  }
}

if ($script:Results.Count -gt 0) {
  Write-Host ''
  Say 'SAZETAK:'
  foreach ($r in $script:Results) { Say ('  {0,-28} {1,-10} {2}' -f $r.Step, $r.Status, $r.Detail) }
  $failed = @($script:Results | Where-Object { $_.Status -eq 'FAIL' }).Count
  $unver = @($script:Results | Where-Object { $_.Status -eq 'UNVERIFIED' }).Count
  if ($exitCode -eq 0 -and $failed -gt 0) { $exitCode = 1 }
  if ($exitCode -eq 0 -and $unver -gt 0) { $exitCode = 4 }
}
Say ('Izlazni kod: {0} (0 PASS, 1 FAIL, 2 los ulaz, 3 prekinuto, 4 neproverno)' -f $exitCode)
exit $exitCode
