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
#          claude codex grok antigravity muse claude-plugins muse-plugin agy-plugins hub agent-setup signin github-signin
#          ("agy"/"gemini" = antigravity, "rg" = ripgrep, "powershell" = pwsh, "gitlab" = glab, "postgres" = psql,
#           "cloudflare" = cf)
#   Off by default (add with --with-<name>): docker glab psql (PostgreSQL command-line tools only) muse-plugin (community Claude Code plugin for Muse)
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
    $no = @(); $with = @(); $listOnly = $false; $showHelp = $false
    foreach ($a in $args) {
        $o = "$a".Trim()
        if ($o -match '^--?no-(.+)$') { $no += $Matches[1].ToLower() }
        elseif ($o -match '^--?with-(.+)$') { $with += $Matches[1].ToLower() }
        elseif ($o -match '^--?list-skipped$') { $listOnly = $true }
        elseif ($o -match '^(--?help|-h|/\?)$') { $showHelp = $true }
        elseif ($o -match '^-') { Write-Host "Unknown option: $o (try --help)" -ForegroundColor Red; return }
        elseif ($o) { $ProjectId = $o }
    }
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
        Write-Host 'Names: every tool in the tool list. See them, with what''s on and off, using  hub tools'
        Write-Host '       (or tools.json in the Agent Hub folder). Off by default: docker, glab, psql.'
        Write-Host 'Your choices are saved in ~\.agent-hub\tools.json (change them any time with  hub tools on/off).'
        return
    }
    $InstallDir = Join-Path $HOME 'agent-hub'
    if ($env:AGENT_HUB_DIR) { $InstallDir = $env:AGENT_HUB_DIR }
    $hubHome = Join-Path $HOME '.agent-hub'
    if ($env:AGENT_HUB_HOME) { $hubHome = $env:AGENT_HUB_HOME }
    New-Item -ItemType Directory -Force -Path $hubHome | Out-Null

    # ---------- the tool list (catalog) and your choices ----------
    $catalog = $null
    try {
        if ($env:AGENT_HUB_CATALOG) { $catalog = Get-Content $env:AGENT_HUB_CATALOG -Raw | ConvertFrom-Json }
        elseif ($env:AGENT_HUB_DIR -and (Test-Path (Join-Path $env:AGENT_HUB_DIR 'tools.json'))) {
            # a specific Agent Hub folder (used by the automated tests)
            $catalog = Get-Content (Join-Path $env:AGENT_HUB_DIR 'tools.json') -Raw | ConvertFrom-Json
        }
        else {
            $r = Invoke-RestMethod -UseBasicParsing 'https://raw.githubusercontent.com/critchie18/agent-hub/main/tools.json'
            if ($r -is [string]) { $catalog = $r | ConvertFrom-Json } else { $catalog = $r }
        }
    } catch { }
    if ((-not $catalog -or -not $catalog.tools) -and (Test-Path (Join-Path $InstallDir 'tools.json'))) {
        try { $catalog = Get-Content (Join-Path $InstallDir 'tools.json') -Raw | ConvertFrom-Json } catch { }
    }
    if (-not $catalog -or -not $catalog.tools) {
        Write-Host "Couldn't download the tool list. Check your internet connection and try again." -ForegroundColor Red
        return
    }
    function Get-Uniq($list) {
        $seen = @{}; $out = New-Object System.Collections.ArrayList
        foreach ($x in @($list)) { if ($x -and -not $seen.ContainsKey($x)) { $seen[$x] = $true; [void]$out.Add($x) } }
        return , @($out)
    }
    $userFile = Join-Path $hubHome 'tools.json'
    function Save-UserTools($onList, $offList, $toolsList) {
        $obj = [ordered]@{
            comment = 'Your Agent Hub tool choices on this computer. Change them with: hub tools on <name> / hub tools off <name> / hub tools add / hub tools remove'
            on = @($onList); off = @($offList); tools = @($toolsList)
        }
        [IO.File]::WriteAllText($userFile, (ConvertTo-Json -InputObject $obj -Depth 10), (New-Object System.Text.UTF8Encoding $false))
    }
    # Convert the older "installer-skip" file the first time
    $oldSkip = Join-Path $hubHome 'installer-skip'
    if (-not (Test-Path $userFile) -and (Test-Path $oldSkip)) {
        $lines = @(Get-Content $oldSkip | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        Save-UserTools @($lines | Where-Object { $_.StartsWith('+') } | ForEach-Object { $_.Substring(1) }) @($lines | Where-Object { -not $_.StartsWith('+') }) @()
        Move-Item $oldSkip "$oldSkip.migrated" -Force
    }
    $userOn = @(); $userOff = @(); $userTools = @()
    if (Test-Path $userFile) {
        try { $u = Get-Content $userFile -Raw | ConvertFrom-Json }
        catch { Write-Host "Your tool settings file ($userFile) isn't valid JSON. Fix it, or delete it to start over." -ForegroundColor Red; return }
        $userOn = @($u.on | Where-Object { $_ }); $userOff = @($u.off | Where-Object { $_ }); $userTools = @($u.tools | Where-Object { $_ })
    }
    # Names and nicknames (aliases) -> tool names
    $allTools = @($catalog.tools) + @($userTools)
    function Resolve-ToolName($n) {
        $n = "$n".ToLower()
        foreach ($t in $allTools) { if ($t.name -eq $n -or (@($t.aliases) -contains $n)) { return $t.name } }
        return $null
    }
    $noN = @(); $withN = @()
    foreach ($pair in @(@('no', $no), @('with', $with))) {
        foreach ($n in @($pair[1])) {
            if (-not $n) { continue }
            $r = Resolve-ToolName $n
            if (-not $r) {
                Write-Host "Unknown tool name: '$n'." -ForegroundColor Red
                Write-Host "Names: $(($allTools | ForEach-Object { $_.name }) -join ' ')"
                return
            }
            if ($pair[0] -eq 'no') { $noN += $r } else { $withN += $r }
        }
    }
    if ($noN.Count -or $withN.Count) {
        $userOn = Get-Uniq (@($userOn | Where-Object { $noN -notcontains $_ }) + $withN)
        $userOff = Get-Uniq (@($userOff | Where-Object { $withN -notcontains $_ }) + $noN)
        Save-UserTools $userOn $userOff $userTools
    }
    # The tools for Windows, in install order (your own tools go before the setup steps)
    $catW = @($catalog.tools | Where-Object { $_.windows })
    $mine = @($userTools | Where-Object { $_.windows } | ForEach-Object { $_ | Add-Member -NotePropertyName custom -NotePropertyValue $true -Force -PassThru })
    $firstSetup = -1
    for ($k = 0; $k -lt $catW.Count; $k++) { if ($catW[$k].stage) { $firstSetup = $k; break } }
    if ($firstSetup -lt 0) { $tools = @($catW) + @($mine) }
    elseif ($firstSetup -eq 0) { $tools = @($mine) + @($catW) }
    else { $tools = @($catW[0..($firstSetup - 1)]) + @($mine) + @($catW[$firstSetup..($catW.Count - 1)]) }
    $Why = @{}; $offNames = @()
    foreach ($t in $tools) {
        $isOff = $userOff -contains $t.name; $isOn = $userOn -contains $t.name
        if ($isOff) { $on = $false } elseif ($isOn) { $on = $true } else { $on = ($t.default -ne $false) }
        if (-not $on) {
            $offNames += $t.name
            if ($isOff) { $Why[$t.name] = 'left out' } else { $Why[$t.name] = "off by default (add --with-$($t.name))" }
        }
    }
    $leftOut = @($userOff)
    $added = @($tools | Where-Object { ($_.default -eq $false) -and ($userOn -contains $_.name) -and ($userOff -notcontains $_.name) } | ForEach-Object { $_.name })
    $offNow = @($tools | Where-Object { ($_.default -eq $false) -and ($userOn -notcontains $_.name) -and ($userOff -notcontains $_.name) } | ForEach-Object { $_.name })
    if ($listOnly) {
        if ($leftOut.Count) { Write-Host "Left out: $($leftOut -join ' ')" } else { Write-Host 'Nothing is left out.' }
        if ($added.Count) { Write-Host "Added (off by default): $($added -join ' ')" }
        if ($offNow.Count) { Write-Host "Off unless you add them: $($offNow -join ' ') (use --with-<name>)" }
        return
    }
    $Skip = ',' + (($env:AGENT_HUB_SKIP + '') -replace '\s', '') + ',' + ($offNames -join ',') + ','
    $SkipLogin = ($env:AGENT_HUB_SKIP_LOGIN -eq '1')
    # Isolate PATH and execution policy when running fixture installers.
    $ProcessOnly = ($env:AGENT_HUB_PROCESS_ONLY -eq '1')
    $Strict = ($env:AGENT_HUB_STRICT -eq '1')
    $RepoUrl = 'https://github.com/critchie18/agent-hub.git'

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
        if ($ProcessOnly) { return }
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
        if ($ProcessOnly) {
            if ($Prepend -or -not (($env:Path -split ';') -contains $dir)) { $env:Path = $dir + ';' + $env:Path }
            return
        }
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
    # True if a folder is in the saved (Machine or User) PATH that new windows start with.
    function Test-SavedPath($dir) {
        $saved = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
        foreach ($p in ($saved -split ';')) {
            $t = [Environment]::ExpandEnvironmentVariables($p.Trim()).TrimEnd('\')
            if ($t -and $t -ieq $dir.TrimEnd('\')) { return $true }
        }
        return $false
    }
    # After a vendor installer, finds its command even if PATH isn't updated yet,
    # and makes sure new windows will find it too.
    function Find-Program($name) {
        Update-SessionPath
        $found = Get-Program $name
        if ($found) {
            # Found only through this window's PATH? Save its folder so new windows find it too.
            $dir = Split-Path $found -Parent
            if (-not (Test-SavedPath $dir)) { Add-UserPath $dir; Write-Host "  Added $dir to your PATH (for new windows)." }
            return $true
        }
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
    function Invoke-Tool($name, [scriptblock]$install, $versionProgram, $versionArgs, $needs) {
        if ($Skip -like "*,$name,*") {
            $why = $Why[$name]; if (-not $why) { $why = 'left out' }
            Add-Result $name 'skipped' $why
            return
        }
        # Steps that need a tool you left out (and don't have) are skipped rather than failed.
        foreach ($need in @($needs | Where-Object { $_ })) {
            if (($Skip -like "*,$($need.tool),*") -and -not (Test-Program $need.command)) {
                Add-Result $name 'skipped' "needs $($need.tool) (left out)"; return
            }
        }
        Write-Section $name
        $ok = $false
        try { $ok = [bool](& $install) } catch { Write-Warn $_.Exception.Message; $ok = $false }
        if ($ok) {
            $ver = ''
            if ($versionProgram) {
                $exe = if ($name -eq 'grok') { Join-Path (Get-GrokHome) 'bin\grok.exe' } else { Get-Program $versionProgram }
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
    if ($leftOut.Count) { Write-Note "Leaving out (your choice, remembered): $($leftOut -join ' '). To include one again: --with-<name>" }
    if ($offNow.Count) { Write-Note "Off unless you add them: $($offNow -join ' ') (use --with-<name>)" }
    Write-Note 'See and change your tools any time:  hub tools'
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
        if (-not $ProcessOnly -and @('Undefined', 'Restricted', 'AllSigned') -contains "$policy") {
            Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force -ErrorAction Stop
            Write-Note 'Allowed PowerShell to run installed commands for your account (RemoteSigned).'
        }
    } catch {
        Write-Warn 'Your organization controls PowerShell script settings. If "hub" or "codex" are blocked, type hub.cmd or codex.cmd instead.'
    }

    $Builtins = @{}

    # ---------- tools with their own code (the rest install from the tool list) ----------
    $Builtins['python'] = {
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
    }
    $Builtins['curl'] = { if (Test-Program 'curl') { $true } else { Invoke-Winget 'cURL.cURL' } }
    $Builtins['docker'] = {
        Write-Note 'Docker Desktop needs Windows Subsystem for Linux (WSL 2); it sets that up the first time you open it,'
        Write-Note 'and Windows may ask you to restart.'
        Invoke-Winget 'Docker.DockerDesktop'
    }
    $Builtins['psql'] = {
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
    }


    # ---------- AI apps and coding agents ----------
    $Builtins['codex'] = {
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
    }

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
    # Community plugins: optional, off unless you turn them on (hub tools on muse-plugin).
    $musePlugin = @(
        @{ Source = 'rtravellin/muse-code-plugin-cc'; Market = 'meta-muse-code'; Id = 'muse@meta-muse-code' }   # community (not Meta): /muse:review
    )
    function Install-CcPlugins($list) {
        $claude = Get-Program 'claude'
        if (-not $claude) { Write-Warn 'Needs Claude Code first (open a new window and run this again).'; return $false }
        $allOk = $true
        foreach ($pl in $list) {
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
    $Builtins['claude-plugins'] = { Install-CcPlugins $ccPlugins }
    $Builtins['muse-plugin'] = { Install-CcPlugins $musePlugin }

    # ---------- Antigravity CLI plugins ----------
    $agyPlugins = @(
        @{ Name = 'conductor'; Url = 'https://github.com/gemini-cli-extensions/conductor' }   # Google: Conductor
    )
    $Builtins['agy-plugins'] = {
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
    $Builtins['hub'] = {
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
    }

    # Hub rules for every AI tool in every folder, and internet access for Codex's sandbox.
    $Builtins['agent-setup'] = {
        $hub = Get-Program 'hub'
        if (-not $hub) { Write-Warn 'Needs the hub command.'; return $false }
        # npm may use a custom global directory instead of %APPDATA%\npm.
        # Scope this hint to setup. Hub still verifies the full Codex npm layout.
        $previousPrefix = $env:NPM_CONFIG_PREFIX
        try {
            $npm = Get-Program 'npm'
            if ($npm) {
                $prefix = & $npm prefix -g
                if ($LASTEXITCODE -eq 0 -and $prefix -is [string]) { $env:NPM_CONFIG_PREFIX = $prefix.Trim() }
            }
            & $hub setup-agents | Out-Host
            return ($LASTEXITCODE -eq 0)
        } finally { $env:NPM_CONFIG_PREFIX = $previousPrefix }
    }

    $Builtins['signin'] = {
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
    $Builtins['github-signin'] = {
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
    }


    # Grok's managed Windows launchers are copies of the selected executable.
    $GrokUnifiedUrl = 'https://x.ai/cli/unified/install.ps1'
    function Get-GrokState($grokHome) {
        $bin = Join-Path $grokHome 'bin'
        $exe = Join-Path $bin 'grok.exe'
        $hostExe = Join-Path $bin 'agent-host.exe'
        $versionFile = Join-Path $bin 'agent-host.version'
        $switchFile = Join-Path $grokHome 'channel-switch.json'
        $configFile = Join-Path $grokHome 'config.toml'
        $config = if (Test-Path -LiteralPath $configFile) {
            Get-Content -LiteralPath $configFile -Raw -ErrorAction Stop
        }
        $channel = ''
        $inCli = $false
        $seenChannel = $false
        foreach ($line in ($config -split '\r?\n')) {
            if ($line -match '^\s*\[') { $inCli = $line -cmatch '^\s*\[cli\]\s*(#.*)?$' }
            if ($inCli -and $line -cmatch '^\s*channel\s*=') {
                if ($seenChannel -or $line -cnotmatch '^\s*channel\s*=\s*(?:"([\w-]+)"|''([\w-]+)'')\s*(#.*)?$') {
                    throw 'Grok config.toml has an invalid or duplicate channel.'
                }
                $channel = $Matches[1] + $Matches[2]
                $seenChannel = $true
            }
        }
        $hasSwitch = Test-Path -LiteralPath $switchFile
        $hasHost = Test-Path -LiteralPath $hostExe
        $hasVersion = Test-Path -LiteralPath $versionFile
        if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
            if ($channel -or $hasSwitch -or $hasHost -or $hasVersion -or $config -cmatch '(?m)^\s*\[cli\.channels\.unified') {
                throw 'Grok has channel or switch markers without a managed executable.'
            }
            return @{ Kind = 'fresh' }
        }

        $hash = (Get-FileHash -LiteralPath $exe -ErrorAction Stop).Hash
        $isUnified = $channel -cin @('unified', 'unified-alpha', 'unified-stable')
        if ($isUnified) {
            $table = '(?m)^\s*\[cli\.channels\.' + [regex]::Escape($channel) + '\][ \t]*(?:#.*)?\r?$'
            if (-not ($hasSwitch -and $hasHost -and $hasVersion) -or $config -cnotmatch $table) {
                throw "Grok's unified installation is missing channel or binary evidence."
            }
            $record = Get-Content -LiteralPath $switchFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            if ($record.binary -cne 'agent-host' -or $record.channel -cne $channel -or
                $hash -ne (Get-FileHash -LiteralPath $hostExe -ErrorAction Stop).Hash) {
                throw "Grok's unified switch record, channel or executable does not match."
            }
        } else {
            if ($hasSwitch -or $hasHost -or $hasVersion -or $channel -cnotin @('', 'stable', 'alpha')) {
                throw 'Grok has conflicting or unsupported channel evidence.'
            }
            $downloads = Join-Path $grokHome 'downloads'
            $legacy = Get-ChildItem -LiteralPath $downloads -Filter 'grok-*.exe' -File -ErrorAction SilentlyContinue |
                Where-Object { (Get-FileHash -LiteralPath $_.FullName -ErrorAction Stop).Hash -eq $hash } |
                Select-Object -First 1
            if (-not $legacy) { throw 'Grok does not match a managed legacy executable.' }
        }

        $output = (& $exe --version | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or $output -notmatch '(?<![\w.])\d+\.\d+\.\d+(?![\d.])') {
            throw 'Grok --version did not report an X.Y.Z version.'
        }
        $version = $Matches[0]
        if ($isUnified) {
            $reported = (Get-Content -LiteralPath $versionFile -Raw -ErrorAction Stop).Trim()
            if ($reported -notmatch '^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$' -or $Matches[1] -ne $version) {
                throw "Grok --version does not match bin\agent-host.version."
            }
            return @{ Kind = 'unified'; Channel = $channel; Version = [version]$version }
        }
        if (([version]$version).Major -ne 1) { throw "Grok's legacy layout reported version $version." }
        return @{ Kind = 'legacy' }
    }

    function Test-GrokCommand($exe) {
        $active = Get-Command grok -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $active) { return $false }
        $target = if ($active.CommandType -eq 'Alias') { $active.ResolvedCommand } else { $active }
        if ($target.CommandType -eq 'Application') {
            $item = Get-Item -LiteralPath $target.Source -ErrorAction Stop
            if ($item.LinkType -eq 'SymbolicLink') {
                $linkTarget = @($item.Target)[0]
                if (-not [IO.Path]::IsPathRooted($linkTarget)) { $linkTarget = Join-Path $item.DirectoryName $linkTarget }
                if ([IO.Path]::GetFullPath($linkTarget) -ieq $exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) { return $true }
            } elseif ($item.FullName -ieq $exe) { return $true }
        }
        throw "Another 'grok' command ($($active.Definition)) shadows $exe. Remove or reorder it."
    }

    function Write-GrokSignIn($exe) {
        if ($SkipLogin) { Write-Note 'Grok sign-in was not checked (AGENT_HUB_SKIP_LOGIN=1).'; return }
        $process = New-Object Diagnostics.Process
        try {
            $process.StartInfo.FileName = $exe
            $process.StartInfo.Arguments = 'models'
            $process.StartInfo.UseShellExecute = $false
            $process.StartInfo.RedirectStandardInput = $true
            $process.StartInfo.RedirectStandardOutput = $true
            $process.StartInfo.RedirectStandardError = $true
            [void]$process.Start()
            $process.StandardInput.Close()
            $stdout = $process.StandardOutput.ReadToEndAsync()
            $stderr = $process.StandardError.ReadToEndAsync()
            if (-not $process.WaitForExit(20000)) { $process.Kill(); throw 'timeout' }
            if (-not [Threading.Tasks.Task]::WaitAll(@($stdout, $stderr), 1000)) { throw 'timeout' }
            $output = $stdout.Result + "`n" + $stderr.Result
            if ($output -match 'not (authenticated|signed in|logged in)|please (log|sign) ?in|run .?grok login') {
                Write-Note 'Grok is installed but signed out. Run grok to sign in.'
            } elseif ($process.ExitCode -ne 0 -or -not $stdout.Result.Trim()) {
                throw 'inconclusive status'
            }
        } catch {
            Write-Note 'Grok sign-in could not be checked.'
        } finally {
            $process.Dispose()
        }
    }

    function Get-GrokHome {
        if ($env:GROK_HOME) { return [IO.Path]::GetFullPath($env:GROK_HOME) }
        $profileDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
        return (Join-Path $profileDir '.grok')
    }

    function Install-Grok($url) {
        if ($url -cne $GrokUnifiedUrl) {
            throw "The tool list gives '$url' for Grok. Update Agent Hub to use $GrokUnifiedUrl."
        }
        $grokHome = Get-GrokHome
        $bin = Join-Path $grokHome 'bin'
        $exe = Join-Path $bin 'grok.exe'
        Update-SessionPath
        [void](Test-GrokCommand $exe)
        $before = Get-GrokState $grokHome
        if ($before.Kind -eq 'unified') {
            Write-Note "Updating Grok Build on $($before.Channel)."
            & $exe update | Out-Host
            if ($LASTEXITCODE -ne 0) { throw 'grok update failed.' }
        } else {
            Write-Note 'Installing Grok Build from the unified channel.'
            $scriptPath = Join-Path ([IO.Path]::GetTempPath()) ("hub-grok-{0}.ps1" -f [guid]::NewGuid())
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $GrokUnifiedUrl -OutFile $scriptPath -ErrorAction Stop
                $powerShell = Join-Path $PSHOME 'powershell.exe'
                if ($PSVersionTable.PSEdition -eq 'Core') { $powerShell = Join-Path $PSHOME 'pwsh.exe' }
                & $powerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $scriptPath | Out-Host
                if ($LASTEXITCODE -ne 0) { throw "Grok's unified installer exited with code $LASTEXITCODE." }
            } finally {
                Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue
            }
        }
        $after = Get-GrokState $grokHome
        if ($after.Kind -ne 'unified') { throw 'Grok did not end up on the unified channel.' }
        if ($before.Kind -eq 'unified' -and ($after.Channel -cne $before.Channel -or $after.Version -lt $before.Version)) {
            throw "Grok changed from $($before.Channel) $($before.Version) to $($after.Channel) $($after.Version) during update."
        }
        Update-SessionPath
        if (-not (Test-GrokCommand $exe)) { Add-UserPath $bin }
        if (-not (Test-GrokCommand $exe)) { throw "Grok is installed in $bin. Open a new terminal to refresh PATH." }
        Write-GrokSignIn $exe
        return $true
    }

    # Installs a tool from its tool-list entry (winget, npm, uv, or an official script).
    function Install-Generic($t) {
        $spec = $t.windows
        if ($t.name -eq 'grok' -and -not $t.custom) { return (Install-Grok $spec.script) }
        $ok = $false
        if ($spec.winget) { $ok = Invoke-Winget $spec.winget }
        elseif ($spec.npm) { $ok = Invoke-Npm install -g $spec.npm }
        elseif ($spec.uv) {
            $uv = Get-Program 'uv'
            if (-not $uv) { Write-Warn 'Needs uv first.'; return $false }
            $listed = (& $uv tool list 2>$null) | Out-String
            if ($listed -match ('(?m)^' + [regex]::Escape($spec.uv) + ' ')) { & $uv tool upgrade $spec.uv | Out-Host } else { & $uv tool install $spec.uv | Out-Host }
            $ok = ($LASTEXITCODE -eq 0)
            Add-UserPath (Join-Path $HOME '.local\bin')
        }
        elseif ($spec.script) { $ok = Invoke-VendorInstaller $spec.script }
        else { Write-Warn 'The tool list doesn''t say how to install this on Windows.'; return $false }
        if (-not $ok) { return $false }
        if ($t.command) { return (Find-Program $t.command) }
        return $true
    }

    # One step per tool, in the tool list's order.
    $VersionOverride = @{ 'github-signin' = @('gh', @('api', 'user', '--jq', '.login')) }
    foreach ($t in $tools) {
        if (($t.stage -eq 'signin') -and $SkipLogin) { Add-Result $t.name 'skipped' 'AGENT_HUB_SKIP_LOGIN=1'; continue }
        $vp = $t.command
        $va = @($t.versionArgs | Where-Object { $_ })
        if ($VersionOverride.ContainsKey($t.name)) { $vp = $VersionOverride[$t.name][0]; $va = $VersionOverride[$t.name][1] }
        if (($t.windows.builtin -eq $true) -and -not $t.custom) {
            $sb = $Builtins[$t.name]
            if (-not $sb) { Add-Result $t.name 'FAILED' 'this installer has no code for it (update Agent Hub)'; $script:Failed++; continue }
        } else {
            $currentTool = $t
            $sb = { Install-Generic $currentTool }
        }
        Invoke-Tool $t.name $sb $vp $va $t.needs
    }

    # ---------- summary ----------
    Write-Section 'Summary'
    foreach ($r in $script:Results) {
        $color = 'Yellow'
        if ($r.Status -eq 'OK') { $color = 'Green' } elseif ($r.Status -eq 'FAILED') { $color = 'Red' }
        # One Write-Host per row: the log file (Start-Transcript) puts each -NoNewline piece on its own line.
        Write-Host ('  {0,-15} {1,-8} {2}' -f $r.Name, $r.Status, $r.Detail) -ForegroundColor $color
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
