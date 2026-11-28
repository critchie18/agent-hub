# Agent Hub for Windows: installs OR updates everything, then connects to the hub.
#
# Run in PowerShell (a normal window, not "as administrator"):
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1 | iex"
#
# With options (for example, leave out Muse and Grok), paste this instead:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1))) --no-muse --no-grok
#
# Options:
#   --no-<name>       don't install or update that tool (remembered, so later update runs leave it out too)
#   --with-<name>     include a tool again after an earlier --no-<name>
#   --list-skipped    show which tools you've chosen to leave out, then stop
#   --help            show this help
#   <project-id>      Firebase project (default: agent-hub-rsc)
#   Names: git node jq gh uv python gcloud curl ripgrep fd pwsh github-desktop docker glab psql cf claude-desktop
#          claude codex grok antigravity muse claude-plugins agy-plugins hub agent-setup signin github-signin
#          ("agy"/"gemini" = antigravity, "rg" = ripgrep, "powershell" = pwsh, "gitlab" = glab, "postgres" = psql,
#           "cloudflare" = cf)
#   Off by default (add with --with-<name>): docker glab psql (PostgreSQL command-line tools only)
#
# Tools: Claude Desktop, Claude Code, OpenAI Codex, Grok Build, Google Antigravity CLI,
#        Meta Muse Code, Git, Node.js LTS, jq, GitHub CLI, uv, Python, Google Cloud CLI, Cloudflare cf
#        (curl is built into Windows), the hub command, and Claude Code review plugins:
#        OpenAI's Codex plugin, xAI's Grok Build plugin, Trail of Bits' second-opinion, and
#        Google's Conductor (also installed into Antigravity).
#
# Run it again any time to update everything. One tool failing doesn't stop the
# others; a summary at the end lists what worked. Windows may ask "Do you want to
# allow this app to make changes?" for some installers: click Yes.

function Invoke-AgentHubInstall {
    $ErrorActionPreference = 'Continue'
    $ProgressPreference = 'SilentlyContinue'
    # Show the symbols other programs print (such as ... and check marks) correctly.
    $oldOutputEncoding = [Console]::OutputEncoding
    try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch { }

    $ProjectId = 'agent-hub-rsc'
    if ($env:AGENT_HUB_PROJECT) { $ProjectId = $env:AGENT_HUB_PROJECT.Trim() }

    # ---------- options: --no-<name>, --with-<name>, --list-skipped, --help ----------
    $validNames = @('git', 'node', 'jq', 'gh', 'uv', 'python', 'gcloud', 'curl', 'ripgrep', 'fd', 'pwsh', 'github-desktop', 'docker', 'glab', 'psql', 'cf',
        'claude-desktop', 'claude', 'codex', 'grok', 'antigravity', 'muse', 'claude-plugins', 'agy-plugins', 'hub', 'agent-setup',
        'signin', 'github-signin')
    $defaultOff = @('docker', 'glab', 'psql')   # installed only if you add --with-<name>
    $no = @(); $with = @(); $listOnly = $false; $showHelp = $false; $problem = $null
    foreach ($a in $args) {
        $o = "$a".Trim()
        if ($o -match '^--?no-(.+)$') { $no += $Matches[1].ToLower() }
        elseif ($o -match '^--?with-(.+)$') { $with += $Matches[1].ToLower() }
        elseif ($o -match '^--?list-skipped$') { $listOnly = $true }
        elseif ($o -match '^(--?help|-h|/\?)$') { $showHelp = $true }
        elseif ($o -match '^-') { $problem = "Unknown option: $o (try --help)" }
        elseif ($o) { $ProjectId = $o }
    }
    $aliases = @{ 'agy' = 'antigravity'; 'gemini' = 'antigravity'; 'claude-code' = 'claude'; 'rg' = 'ripgrep'; 'powershell' = 'pwsh'; 'gitlab' = 'glab'; 'postgres' = 'psql'; 'postgresql' = 'psql'; 'cloudflare' = 'cf' }
    $no = @($no | ForEach-Object { if ($aliases.ContainsKey($_)) { $aliases[$_] } else { $_ } })
    $with = @($with | ForEach-Object { if ($aliases.ContainsKey($_)) { $aliases[$_] } else { $_ } })
    foreach ($n in ($no + $with)) {
        if ($validNames -notcontains $n) { $problem = "Unknown tool name: '$n'. Valid names: $($validNames -join ' ')" }
    }
    if ($problem) { Write-Host $problem -ForegroundColor Red; return }
    if ($showHelp) {
        Write-Host 'Agent Hub installer for Windows: installs OR updates everything, then connects to the hub.'
        Write-Host ''
        Write-Host 'With options, paste this in PowerShell (example leaves out Muse and Grok):'
        Write-Host '  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1))) --no-muse --no-grok'
        Write-Host ''
        Write-Host 'Options:'
        Write-Host '  --no-<name>       don''t install or update that tool (remembered for later runs)'
        Write-Host '  --with-<name>     include a tool again after an earlier --no-<name>'
        Write-Host '  --list-skipped    show which tools you''ve chosen to leave out'
        Write-Host '  <project-id>      Firebase project (default: agent-hub-rsc)'
        Write-Host ''
        Write-Host "Names: $($validNames -join ' ')"
        Write-Host '       ("agy"/"gemini" = antigravity, "rg" = ripgrep, "powershell" = pwsh, "gitlab" = glab, "postgres" = psql, "cloudflare" = cf)'
        Write-Host "Off by default (add with --with-<name>): $($defaultOff -join ' ')"
        return
    }
    # Your choices are remembered, so later update runs do the same:
    # one name per line = left out; "+name" = an off-by-default tool you added.
    $hubHome = Join-Path $HOME '.agent-hub'
    if ($env:AGENT_HUB_HOME) { $hubHome = $env:AGENT_HUB_HOME }
    $skipFile = Join-Path $hubHome 'installer-skip'
    $remembered = @(); $addedBefore = @()
    if (Test-Path $skipFile) {
        foreach ($line in (Get-Content $skipFile | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
            if ($line.StartsWith('+')) { $addedBefore += $line.Substring(1) } else { $remembered += $line }
        }
    }
    # Left out = remembered + this run's --no-..., minus this run's --with-...
    $chosen = @(($remembered + $no) | Where-Object { $with -notcontains $_ } | Select-Object -Unique)
    # Added (off-by-default tools) = remembered + this run's --with-..., minus this run's --no-...
    $added = @(($addedBefore + $with) | Where-Object { ($defaultOff -contains $_) -and ($no -notcontains $_) } | Select-Object -Unique)
    $offNow = @($defaultOff | Where-Object { ($added -notcontains $_) -and ($chosen -notcontains $_) })
    if ($no.Count -or $with.Count) {
        New-Item -ItemType Directory -Force -Path $hubHome | Out-Null
        Set-Content -Path $skipFile -Value (@($chosen) + @($added | ForEach-Object { "+$_" })) -Encoding ASCII
    }
    if ($listOnly) {
        if ($chosen.Count) { Write-Host "Left out: $($chosen -join ' ')" } else { Write-Host 'Nothing is left out.' }
        if ($added.Count) { Write-Host "Added (off by default): $($added -join ' ')" }
        if ($offNow.Count) { Write-Host "Off unless you add them: $($offNow -join ' ') (use --with-<name>)" }
        return
    }
    $Skip = ',' + (($env:AGENT_HUB_SKIP + '') -replace '\s', '') + ',' + ($chosen -join ',') + ',' + ($offNow -join ',') + ','
    $InstallDir = Join-Path $HOME 'agent-hub'
    if ($env:AGENT_HUB_DIR) { $InstallDir = $env:AGENT_HUB_DIR }
    $SkipLogin = ($env:AGENT_HUB_SKIP_LOGIN -eq '1')
    $Strict = ($env:AGENT_HUB_STRICT -eq '1')
    $RepoUrl = 'https://github.com/critchie18/agent-hub.git'

    # step -> tools it needs: @(tool name, command it provides)
    $Needs = @{
        'claude-plugins' = @(, @('claude', 'claude'))
        'agy-plugins'    = @(, @('antigravity', 'agy'))
        'agent-setup'    = @(, @('hub', 'hub'))
        'signin'         = @(@('hub', 'hub'), @('gcloud', 'gcloud'))
        'github-signin'  = @(@('gh', 'gh'), @('git', 'git'))
    }

    $script:Results = New-Object System.Collections.ArrayList
    $script:Failed = 0

    function Write-Section($text) { Write-Host ''; Write-Host "== $text ==" -ForegroundColor Cyan }
    function Write-Note($text) { Write-Host "  $text" }
    function Write-Warn($text) { Write-Host "  ! $text" -ForegroundColor Yellow }

    # Finds a real program (.exe/.cmd), never a .ps1, so script policies can't block it.
    function Get-Program($name) {
        $c = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($c) { return $c.Source }
        return $null
    }
    function Test-Program($name) { return [bool](Get-Program $name) }

    # Reloads PATH so programs installed a moment ago can be found in this window.
    function Update-SessionPath {
        $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $user = [Environment]::GetEnvironmentVariable('Path', 'User')
        $seen = @{}
        $parts = New-Object System.Collections.ArrayList
        foreach ($p in (($machine + ';' + $user + ';' + $env:Path) -split ';')) {
            $t = $p.Trim()
            if ($t -and -not $seen.ContainsKey($t.ToLower())) { $seen[$t.ToLower()] = $true; [void]$parts.Add($t) }
        }
        $env:Path = ($parts -join ';')
    }
    # Adds a folder to your PATH permanently (for new windows) and right now.
    # -Prepend puts it ahead of Windows' "python" Store shortcut.
    function Add-UserPath($dir, [switch]$Prepend) {
        if (-not (Test-Path $dir)) { return }
        $user = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not $user) { $user = '' }
        $already = $false
        foreach ($p in ($user -split ';')) { if ($p.Trim().TrimEnd('\') -ieq $dir.TrimEnd('\')) { $already = $true } }
        if (-not $already) {
            if ($Prepend) { $newPath = ($dir + ';' + $user).TrimEnd(';') } else { $newPath = ($user.TrimEnd(';') + ';' + $dir).TrimStart(';') }
            [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
        }
        Update-SessionPath
        if ($Prepend -or -not (($env:Path -split ';') -contains $dir)) { $env:Path = $dir + ';' + $env:Path }
    }
    # After a vendor installer, finds its command even if PATH isn't updated yet.
    function Find-Program($name) {
        Update-SessionPath
        if (Test-Program $name) { return $true }
        $candidates = @(
            (Join-Path $HOME '.local\bin'),
            (Join-Path $HOME ".$name\bin"),
            (Join-Path $env:LOCALAPPDATA "Programs\$name"),
            (Join-Path $env:LOCALAPPDATA "Programs\$name\bin"),
            (Join-Path $env:LOCALAPPDATA "$name\bin"),
            (Join-Path $env:APPDATA 'npm')
        )
        foreach ($d in $candidates) {
            foreach ($ext in @('.exe', '.cmd', '.bat')) {
                if (Test-Path (Join-Path $d "$name$ext")) { Add-UserPath $d; return (Test-Program $name) }
            }
        }
        Write-Warn "The installer finished, but the '$name' command can't be found. Open a new window and run this again."
        return $false
    }

    function Add-Result($name, $status, $detail) {
        [void]$script:Results.Add([pscustomobject]@{ Name = $name; Status = $status; Detail = $detail })
    }
    # Runs one tool's installer; a failure never stops the whole script.
    function Invoke-Tool($name, [scriptblock]$install, $versionProgram, $versionArgs) {
        if ($Skip -like "*,$name,*") {
            if (($defaultOff -contains $name) -and ($chosen -notcontains $name)) { Add-Result $name 'skipped' "off by default (add --with-$name)" }
            else { Add-Result $name 'skipped' 'left out' }
            return
        }
        # Steps that need a tool you left out (and don't have) are skipped rather than failed.
        if ($Needs.ContainsKey($name)) {
            foreach ($need in $Needs[$name]) {
                if (($Skip -like "*,$($need[0]),*") -and -not (Test-Program $need[1])) {
                    Add-Result $name 'skipped' "needs $($need[0]) (left out)"; return
                }
            }
        }
        Write-Section $name
        $ok = $false
        try { $ok = [bool](& $install) } catch { Write-Warn $_.Exception.Message; $ok = $false }
        if ($ok) {
            $ver = ''
            if ($versionProgram) {
                $exe = Get-Program $versionProgram
                if ($exe) {
                    if (-not $versionArgs) { $versionArgs = @('--version') }
                    try { $ver = ((& $exe @versionArgs 2>$null) | Select-Object -First 1) -as [string] } catch { }
                }
            }
            Write-Host "  OK $ver" -ForegroundColor Green
            Add-Result $name 'OK' $ver
        } else {
            Write-Host "  FAILED: $name (carrying on with the rest)" -ForegroundColor Red
            Add-Result $name 'FAILED' 'see the messages above'
            $script:Failed++
        }
    }

    # winget: install, or upgrade if already installed.
    function Invoke-Winget($id, $override) {
        $common = @('--id', $id, '--exact', '--source', 'winget', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity')
        if ($override) { $common += @('--override', $override) }
        $listed = (& winget list --id $id --exact --source winget --accept-source-agreements --disable-interactivity 2>$null) | Out-String
        if ($listed -match [regex]::Escape($id)) {
            Write-Note "Already installed; checking for an update..."
            & winget upgrade @common | Out-Host
        } else {
            Write-Note "Installing $id ..."
            & winget install @common | Out-Host
        }
        $code = $LASTEXITCODE
        # 0 = done; -1978335189 = no update available; -1978335135 = already installed;
        # 3010/1641 = done, restart needed later
        $okCodes = @(0, -1978335189, -1978335135, 3010, 1641)
        Update-SessionPath
        if ($okCodes -contains $code) { return $true }
        Write-Warn "winget exit code $code for $id"
        return $false
    }

    # Runs a vendor's official PowerShell installer in a separate PowerShell, so it can't close this window.
    function Invoke-VendorInstaller($url) {
        $cmd = "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; `$ProgressPreference='SilentlyContinue'; irm '$url' | iex"
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command $cmd | Out-Host
        $code = $LASTEXITCODE
        Update-SessionPath
        if ($code -ne 0) { Write-Warn "The installer from $url ended with code $code"; return $false }
        return $true
    }

    function Invoke-Npm {
        $npm = Get-Program 'npm'
        if (-not $npm) { Write-Warn 'Needs Node.js first (open a new window and run this again if Node.js was just installed).'; return $false }
        & $npm @args --no-audit --no-fund --no-update-notifier --loglevel=error | Out-Host
        Update-SessionPath
        return ($LASTEXITCODE -eq 0)
    }

    # ============================ start ============================

    # ---------- log file: a copy of everything this run prints ----------
    $logDir = Join-Path $hubHome 'logs'
    $logFile = Join-Path $logDir ('install-{0:yyyyMMdd-HHmmss}.log' -f (Get-Date))
    $transcribing = $false
    try {
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
        # keep the 9 most recent older logs (plus this one)
        Get-ChildItem $logDir -Filter 'install-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending |
            Select-Object -Skip 9 | Remove-Item -Force -ErrorAction SilentlyContinue
        Start-Transcript -Path $logFile -Force | Out-Null
        $transcribing = $true
    } catch { }
    function Stop-InstallLog {
        if (-not $transcribing) { return }
        Write-Host ''
        Write-Note "A copy of everything above is saved in: $logFile"
        Write-Note 'To share it, upload that file.'
        try { Stop-Transcript | Out-Null } catch { }
    }
    Write-Host ("Agent Hub installer log: {0:yyyy-MM-dd HH:mm:ss}, Windows {1}, PowerShell {2}, options: {3}" -f (Get-Date), [Environment]::OSVersion.Version, $PSVersionTable.PSVersion, $(if ($args.Count) { $args -join ' ' } else { 'none' }))

    Write-Host 'Agent Hub: install or update everything (Windows)' -ForegroundColor Cyan
    Write-Note "Firebase project: $ProjectId    Agent Hub folder: $InstallDir"
    if ($chosen.Count) { Write-Note "Leaving out (your choice, remembered): $($chosen -join ' '). To include one again: --with-<name>" }
    if ($offNow.Count) { Write-Note "Off unless you add them: $($offNow -join ' ') (use --with-<name>)" }
    Write-Note 'Some installers ask "Do you want to allow this app to make changes?". Click Yes.'

    if (-not (Test-Program 'winget')) {
        Write-Host ''
        Write-Warn 'This needs "App Installer" (winget) from Microsoft. It comes with Windows 10 and 11, but may need an update:'
        Write-Note 'Open the Microsoft Store, search for "App Installer", click Update (or Get), then run this again.'
        Stop-InstallLog
        return
    }

    # Let PowerShell run the small launcher scripts that npm creates (hub, codex): your account only.
    try {
        $policy = Get-ExecutionPolicy -Scope CurrentUser
        if (@('Undefined', 'Restricted', 'AllSigned') -contains "$policy") {
            Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force -ErrorAction Stop
            Write-Note 'Allowed PowerShell to run installed commands for your account (RemoteSigned).'
        }
    } catch {
        Write-Warn 'Your organization controls PowerShell script settings. If "hub" or "codex" are blocked, type hub.cmd or codex.cmd instead.'
    }

    # ---------- developer tools (winget) ----------
    Invoke-Tool 'git' { Invoke-Winget 'Git.Git' } 'git'
    Invoke-Tool 'node' { Invoke-Winget 'OpenJS.NodeJS.LTS' } 'node'
    Invoke-Tool 'jq' { Invoke-Winget 'jqlang.jq' } 'jq'
    Invoke-Tool 'gh' { Invoke-Winget 'GitHub.cli' } 'gh'
    Invoke-Tool 'uv' { Invoke-Winget 'astral-sh.uv' } 'uv'
    Invoke-Tool 'python' {
        $ok = Invoke-Winget 'Python.Python.3.14'
        if (-not $ok) { Write-Note 'Trying Python 3.13 instead...'; $ok = Invoke-Winget 'Python.Python.3.13' }
        if (-not $ok) { return $false }
        # Make "python" mean this Python (not the Microsoft Store shortcut or an older copy).
        foreach ($v in @('314', '313')) {
            foreach ($d in @((Join-Path $env:LOCALAPPDATA "Programs\Python\Python$v"), (Join-Path $env:ProgramFiles "Python$v"))) {
                if (Test-Path (Join-Path $d 'python.exe')) {
                    Add-UserPath (Join-Path $d 'Scripts') -Prepend
                    Add-UserPath $d -Prepend
                    Write-Note "Python is in $d"
                    return $true
                }
            }
        }
        Write-Warn 'Python was installed, but its folder was not where expected; "py" still works.'
        return $true
    } 'python'
    Invoke-Tool 'gcloud' { Invoke-Winget 'Google.CloudSDK' } 'gcloud'
    Invoke-Tool 'curl' { if (Test-Program 'curl') { $true } else { Invoke-Winget 'cURL.cURL' } } 'curl'
    Invoke-Tool 'ripgrep' { Invoke-Winget 'BurntSushi.ripgrep.MSVC' } 'rg'
    Invoke-Tool 'fd' { Invoke-Winget 'sharkdp.fd' } 'fd'
    Invoke-Tool 'pwsh' { Invoke-Winget 'Microsoft.PowerShell' } 'pwsh'
    Invoke-Tool 'github-desktop' { Invoke-Winget 'GitHub.GitHubDesktop' }
    Invoke-Tool 'docker' {
        Write-Note 'Docker Desktop needs Windows Subsystem for Linux (WSL 2); it sets that up the first time you open it,'
        Write-Note 'and Windows may ask you to restart.'
        Invoke-Winget 'Docker.DockerDesktop'
    } 'docker'
    Invoke-Tool 'glab' { Invoke-Winget 'GLab.GLab' } 'glab'
    Invoke-Tool 'psql' {
        # The official PostgreSQL installer, with only the command-line tools (psql) - no database server.
        $ok = $false
        foreach ($ver in @('18', '17')) {
            if (Invoke-Winget "PostgreSQL.PostgreSQL.$ver" '--mode unattended --unattendedmodeui none --disable-components server,pgAdmin,stackbuilder') { $ok = $true; break }
            if ($ver -eq '18') { Write-Note 'Trying PostgreSQL 17 instead...' }
        }
        if (-not $ok) { return $false }
        foreach ($ver in @('18', '17')) {
            $bin = Join-Path $env:ProgramFiles "PostgreSQL\$ver\bin"
            if (Test-Path (Join-Path $bin 'psql.exe')) { Add-UserPath $bin; break }
        }
        Find-Program 'psql'
    } 'psql'

    # Cloudflare's cf CLI (needs Node.js 22.18+; also installed as "cloudflare", in case another tool is called cf)
    Invoke-Tool 'cf' { (Invoke-Npm install -g 'cf@latest') -and (Find-Program 'cloudflare') } 'cloudflare'

    # ---------- AI apps and coding agents ----------
    Invoke-Tool 'claude-desktop' { Invoke-Winget 'Anthropic.Claude' }
    Invoke-Tool 'claude' { (Invoke-VendorInstaller 'https://claude.ai/install.ps1') -and (Find-Program 'claude') } 'claude'
    Invoke-Tool 'codex' {
        # Codex installed with OpenAI's own Windows installer: keep that one, update it the same way,
        # and remove any extra npm copy so there's only one Codex.
        $standalone = Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe'
        if (Test-Path $standalone) {
            Write-Note "Codex was installed with OpenAI's Windows installer; updating it the same way."
            if (-not (Invoke-VendorInstaller 'https://chatgpt.com/codex/install.ps1')) { return $false }
            $npm = Get-Program 'npm'
            if ($npm) {
                $npmList = (& $npm ls -g --depth=0 2>$null) | Out-String
                if ($npmList -match '@openai/codex') {
                    Write-Note 'Removing the extra npm copy of Codex, so only one copy is left.'
                    [void](Invoke-Npm uninstall -g '@openai/codex')
                }
            }
            return (Find-Program 'codex')
        }
        if (-not ((Invoke-Npm install -g '@openai/codex@latest') -and (Find-Program 'codex'))) { return $false }
        $all = @(Get-Command codex -All -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Source } | Where-Object { $_ -notmatch '\.ps1$' })
        $dirs = @($all | ForEach-Object { Split-Path $_ -Parent } | Select-Object -Unique)
        if ($dirs.Count -gt 1) {
            Write-Warn "There is more than one copy of Codex. The one that runs is $($all[0])."
            Write-Note "The up-to-date copy is the npm one. Other copies: $(($dirs | Select-Object -Skip 1) -join '; ')"
            Write-Note 'If the version shown below is older than expected, uninstall the other copy (Settings > Apps), or ask me how.'
        }
        return $true
    } 'codex'
    Invoke-Tool 'grok' { (Invoke-VendorInstaller 'https://x.ai/cli/install.ps1') -and (Find-Program 'grok') } 'grok'
    Invoke-Tool 'antigravity' { (Invoke-VendorInstaller 'https://antigravity.google/cli/install.ps1') -and (Find-Program 'agy') } 'agy'
    Invoke-Tool 'muse' { (Invoke-VendorInstaller 'https://dev.meta.ai/install.ps1') -and (Find-Program 'muse') } 'muse'

    # ---------- Claude Code review plugins (trusted publishers only) ----------
    $ccPlugins = @(
        @{ Source = 'openai/codex-plugin-cc'; Market = 'openai-codex'; Id = 'codex@openai-codex' },             # OpenAI (official): /codex:review
        @{ Source = 'xai-org/grok-build-plugin-cc'; Market = 'xai-grok-build'; Id = 'grok-build@xai-grok-build' }, # xAI (official): /grok-build:review
        @{ Source = 'trailofbits/skills'; Market = 'trailofbits'; Id = 'second-opinion@trailofbits' },         # Trail of Bits: Codex or Antigravity reviews
        @{ Source = 'gemini-cli-extensions/conductor'; Market = 'conductor'; Id = 'conductor@conductor' }      # Google: Conductor spec/plan/implement/review
    )
    # If Claude Code settings (yours or your organization's) already declare a plugin catalog
    # by this name, returns the source they declare, so it can be added from there.
    function Get-DeclaredMarketplaceSource($name) {
        $configDir = Join-Path $HOME '.claude'
        if ($env:CLAUDE_CONFIG_DIR) { $configDir = $env:CLAUDE_CONFIG_DIR }
        $files = @((Join-Path $configDir 'settings.json'),
                   (Join-Path $env:ProgramFiles 'ClaudeCode\managed-settings.json'),
                   (Join-Path $env:ProgramData 'ClaudeCode\managed-settings.json'))
        foreach ($f in $files) {
            if (-not (Test-Path $f)) { continue }
            try { $json = Get-Content $f -Raw | ConvertFrom-Json } catch { continue }
            if (-not $json.extraKnownMarketplaces) { continue }
            $entry = $json.extraKnownMarketplaces.PSObject.Properties[$name]
            if (-not $entry) { continue }
            $src = $entry.Value.source
            if ($src.source -eq 'github' -and $src.repo) { return $src.repo }
            if (($src.source -eq 'git' -or $src.source -eq 'url') -and $src.url) { return $src.url }
            if (($src.source -eq 'directory' -or $src.source -eq 'file') -and $src.path) { return $src.path }
        }
        return $null
    }
    Invoke-Tool 'claude-plugins' {
        $claude = Get-Program 'claude'
        if (-not $claude) { Write-Warn 'Needs Claude Code first (open a new window and run this again).'; return $false }
        $allOk = $true
        foreach ($pl in $ccPlugins) {
            Write-Note "Plugin $($pl.Id)"
            & $claude plugin marketplace add $pl.Source | Out-Host
            if ($LASTEXITCODE -ne 0) {
                # Your settings (or your organization's) may already declare this catalog from another source.
                $declared = Get-DeclaredMarketplaceSource $pl.Market
                if ($declared) {
                    Write-Note "Your Claude Code settings already list the '$($pl.Market)' catalog at $declared; adding it from there."
                    & $claude plugin marketplace add $declared | Out-Host
                    if ($LASTEXITCODE -ne 0) { Write-Warn "Couldn't add it from $declared either." }
                } else {
                    Write-Note "Your Claude Code settings may already define '$($pl.Market)'; trying to use that."
                }
            }
            & $claude plugin marketplace update $pl.Market | Out-Host
            & $claude plugin install $pl.Id | Out-Host
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "Couldn't install $($pl.Id). To see where your settings point the '$($pl.Market)' catalog, run:  claude plugin marketplace list"
                $allOk = $false; continue
            }
            & $claude plugin update $pl.Id | Out-Host
        }
        return $allOk
    }

    # ---------- Antigravity CLI plugins ----------
    $agyPlugins = @(
        @{ Name = 'conductor'; Url = 'https://github.com/gemini-cli-extensions/conductor' }   # Google: Conductor
    )
    Invoke-Tool 'agy-plugins' {
        $agy = Get-Program 'agy'
        if (-not $agy) { Write-Warn 'Needs the Antigravity CLI first (open a new window and run this again).'; return $false }
        $allOk = $true
        foreach ($pl in $agyPlugins) {
            Write-Note "Antigravity plugin $($pl.Name)"
            $listed = (& $agy plugins list 2>$null) | Out-String
            if ($listed -match ('\b' + [regex]::Escape($pl.Name) + '\b')) {
                # Antigravity has no plugin update command: update = reinstall from the latest source.
                & $agy plugins uninstall $pl.Name 2>$null | Out-Host
            }
            & $agy plugins install $pl.Url | Out-Host
            if ($LASTEXITCODE -ne 0) { $allOk = $false }
        }
        return $allOk
    }

    # ---------- Agent Hub ----------
    Invoke-Tool 'hub' {
        $git = Get-Program 'git'
        if (-not $git) { Write-Warn 'Needs Git first.'; return $false }
        # Changes in the hub folder would block the update. Differences that are only line
        # endings (Windows vs Linux style) are discarded; real changes are saved in git's stash.
        function Clear-HubFolderChanges {
            $dirty = ((& $git -C $InstallDir status --porcelain --untracked-files=no) | Out-String).Trim()
            if (-not $dirty) { return }
            & $git -C $InstallDir diff --ignore-cr-at-eol --quiet
            if ($LASTEXITCODE -eq 0) {
                & $git -C $InstallDir checkout -- . | Out-Host
            } else {
                $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm'
                & $git -C $InstallDir stash push -m "Changes saved by the Agent Hub installer, $stamp" | Out-Host
                Write-Note "Your hub folder had changes of its own; they're saved, not lost (see: git -C `"$InstallDir`" stash list)."
            }
        }
        if (Test-Path (Join-Path $InstallDir '.git')) {
            Clear-HubFolderChanges
            & $git -C $InstallDir pull --ff-only -q | Out-Host
            if ($LASTEXITCODE -ne 0) { Write-Note "(Couldn't check for Agent Hub updates; using the copy you have.)" }
            Clear-HubFolderChanges
        } else {
            & $git clone -q $RepoUrl $InstallDir | Out-Host
            if ($LASTEXITCODE -ne 0) { return $false }
        }
        Push-Location $InstallDir
        try {
            if (-not (Invoke-Npm install)) { return $false }
            if (-not (Invoke-Npm install -g .)) { return $false }
        } finally { Pop-Location }
        # npm rewrites hub.js's line endings when it installs it; don't let that look like a change.
        if (Test-Path (Join-Path $InstallDir '.git')) { Clear-HubFolderChanges }
        Find-Program 'hub'
    } 'hub' @('help')

    # Hub rules for every AI tool in every folder, and internet access for Codex's sandbox.
    Invoke-Tool 'agent-setup' {
        $hub = Get-Program 'hub'
        if (-not $hub) { Write-Warn 'Needs the hub command.'; return $false }
        & $hub setup-agents | Out-Host
        return ($LASTEXITCODE -eq 0)
    }

    if ($SkipLogin) {
        Add-Result 'signin' 'skipped' 'AGENT_HUB_SKIP_LOGIN=1'
        Add-Result 'github-signin' 'skipped' 'AGENT_HUB_SKIP_LOGIN=1'
    } else {
        Invoke-Tool 'signin' {
            $gcloud = Get-Program 'gcloud'
            $hub = Get-Program 'hub'
            if (-not $gcloud) { Write-Warn 'Needs the Google Cloud CLI (open a new window and run this again).'; return $false }
            if (-not $hub) { Write-Warn 'Needs the hub command.'; return $false }
            $adc = Join-Path $env:APPDATA 'gcloud\application_default_credentials.json'
            if ($env:GOOGLE_APPLICATION_CREDENTIALS) { $adc = $env:GOOGLE_APPLICATION_CREDENTIALS }
            if (Test-Path $adc) {
                Write-Note 'Already signed in to Google.'
            } else {
                Write-Note 'Your browser will open: sign in with the SAME Google account that owns the Firebase project, then click Allow.'
                & $gcloud auth application-default login | Out-Host
                if ($LASTEXITCODE -ne 0) { return $false }
            }
            $content = ''
            if (Test-Path $adc) { $content = Get-Content $adc -Raw }
            if ($content -notmatch ('"quota_project_id":\s*"' + [regex]::Escape($ProjectId) + '"')) {
                & $gcloud auth application-default set-quota-project $ProjectId | Out-Host
                if ($LASTEXITCODE -ne 0) { return $false }
            }
            & $hub init $ProjectId | Out-Host
            return ($LASTEXITCODE -eq 0)
        }

        # Sign in to GitHub once so the AIs can push your work; set git's name/email if missing.
        Invoke-Tool 'github-signin' {
            $gh = Get-Program 'gh'
            $git = Get-Program 'git'
            if (-not $gh -or -not $git) { Write-Warn 'Needs Git and the GitHub CLI (open a new window and run this again).'; return $false }
            & $gh auth status *> $null
            if ($LASTEXITCODE -eq 0) {
                Write-Note 'Already signed in to GitHub.'
            } else {
                Write-Note 'Sign in to GitHub, so the AIs can save (push) your work. A code and a link will appear.'
                & $gh auth login --hostname github.com --git-protocol https --web | Out-Host
                if ($LASTEXITCODE -ne 0) { return $false }
            }
            & $gh auth setup-git | Out-Host
            if ($LASTEXITCODE -ne 0) { return $false }
            $name = (& $git config --global user.name) -as [string]
            $email = (& $git config --global user.email) -as [string]
            if (-not $name -or -not $email) {
                $login = (& $gh api user --jq .login 2>$null) -as [string]
                $full = (& $gh api user --jq '.name // empty' 2>$null) -as [string]
                $id = (& $gh api user --jq .id 2>$null) -as [string]
                if ($login) {
                    if (-not $name) { if ($full) { & $git config --global user.name $full } else { & $git config --global user.name $login } }
                    # GitHub's private no-reply address, so your real email isn't published in commits
                    if (-not $email) { & $git config --global user.email "$id+$login@users.noreply.github.com" }
                    Write-Note "Git will record your work as $(& $git config --global user.name) <$(& $git config --global user.email)>."
                }
            }
            return $true
        } 'gh' @('api', 'user', '--jq', '.login')
    }

    # ---------- summary ----------
    Write-Section 'Summary'
    foreach ($r in $script:Results) {
        $color = 'Yellow'
        if ($r.Status -eq 'OK') { $color = 'Green' } elseif ($r.Status -eq 'FAILED') { $color = 'Red' }
        Write-Host ('  {0,-15} ' -f $r.Name) -NoNewline
        Write-Host ('{0,-8} ' -f $r.Status) -ForegroundColor $color -NoNewline
        Write-Host $r.Detail
    }
    Write-Host ''
    if ($script:Failed -gt 0) {
        Write-Warn "$($script:Failed) item(s) failed. Fix what the messages above say, then run this again; it only redoes what's needed."
    } else {
        Write-Host 'All done.' -ForegroundColor Green
    }
    $hubExe = Get-Program 'hub'
    if ($hubExe) {
        Write-Section "What's left to do on this computer (hub doctor)"
        & $hubExe doctor | Out-Host
        Write-Host ''
    }
    Write-Note 'Close this window and open a NEW one so it finds all the new commands.'
    Write-Note 'Sign in to each AI app: see  hub help signin.  Check everything any time:  hub doctor'
    Write-Note 'Reviews in Claude Code: /codex:review (run /codex:setup once first), /grok-build:review,'
    Write-Note 'and /second-opinion:second-opinion for Codex or Antigravity.'
    Write-Note 'Planning with Conductor (Claude Code or Antigravity): /conductor:conductor-setup once per project.'
    Write-Note 'To turn the hub on for a project, run this in the project''s folder:  hub setup-project'

    Stop-InstallLog
    try { [Console]::OutputEncoding = $oldOutputEncoding } catch { }
    if ($Strict -and $script:Failed -gt 0) { throw "$($script:Failed) item(s) failed" }
}

Invoke-AgentHubInstall @args
