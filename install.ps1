param(
  [string]$Version,
  [string]$Integrity,
  [switch]$Uninstall,
  [switch]$Help
)

& {
  param($Bound)

  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  Set-StrictMode -Off

  $Package = '@ai-ecoverse/slicc-jsh'
  $Registry = 'https://registry.npmjs.org'
  $NodeDist = 'https://nodejs.org/dist'
  $NodeMajor = 22
  $InstallUrl = 'https://raw.githubusercontent.com/ai-ecoverse/slicc-jsh/main/install.ps1'
  $Marker = 'slicc-jsh install.ps1'
  $EnvironmentKey = 'HKCU:\Environment'

  function Say($Text) { Write-Host "jsh: $Text" }

  function Get-Usage {
    @"
Install the host jsh ($Package) on Windows.

  irm $InstallUrl | iex
  & ([scriptblock]::Create((irm $InstallUrl))) [-Version X.Y.Z] [-Integrity sha512-...] [-Uninstall]

  -Version X.Y.Z   install that version (default: JSH_VERSION, else the latest)
  -Integrity SRI   refuse a tarball (or registry entry) whose sha512 is not SRI
                   (default: JSH_INTEGRITY; npm view $Package@X.Y.Z dist.integrity)
  -Uninstall       remove JSH_HOME, the jsh shims and the PATH entry it added
  -Help            show this help

Environment: JSH_HOME (default %LOCALAPPDATA%\jsh), JSH_BIN_DIR (default
%JSH_HOME%\bin), JSH_VERSION, JSH_INTEGRITY.
"@
  }

  function Get-NodeHelp {
    @"

jsh needs Node.js $NodeMajor or later. Install it with one of:
  - the installer from https://nodejs.org/en/download
  - winget:    winget install OpenJS.NodeJS.LTS
  - fnm:       fnm install $NodeMajor
  - nvm:       nvm install $NodeMajor
then run this installer again. Or re-run it in a terminal and let it
download Node $NodeMajor into $JshHome\node for jsh alone.

"@
  }

  function Test-Terminal {
    if ([Environment]::GetCommandLineArgs() -match '^[-/]noni') { return $false }
    if ($Host.Name -ne 'ConsoleHost') { return $true }
    -not ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected)
  }

  function Confirm-Yes($Question) {
    (Read-Host "$Question [y/N]") -match '^\s*y(es)?\s*$'
  }

  function Get-FullPath($Path) {
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    $full
  }

  function Invoke-Download($Url, $File) {
    for ($attempt = 1; ; $attempt++) {
      try {
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $File
        return
      } catch {
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        $permanent = $status -ge 400 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429
        if ($permanent -or $attempt -gt 3) { throw }
        Start-Sleep -Seconds ([Math]::Pow(2, $attempt - 1))
      }
    }
  }

  function Get-NativeOutput($Exe, $Arguments) {
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false
    try { (@(& $Exe @Arguments 2>$null) -join "`n").Trim() } catch { '' }
  }

  function Get-NodeVersion($Exe) {
    $out = Get-NativeOutput $Exe @('--version')
    if ($out -match '^v\d+\.\d+\.\d+\S*$') { $out } else { '' }
  }

  function Test-NodeVersion($NodeVersion) {
    $NodeVersion -match '^v(\d+)\.' -and [int]$Matches[1] -ge $NodeMajor
  }

  function Expand-Download($Directory, $Archive, $Into) {
    $tar = "$env:SystemRoot\Sysnative\tar.exe"
    if (-not (Test-Path -LiteralPath $tar)) { $tar = "$env:SystemRoot\System32\tar.exe" }
    if (-not (Test-Path -LiteralPath $tar)) { throw "$tar is needed (Windows 10 1803 or later has it)" }
    New-Item -ItemType Directory -Path "$Directory\$Into" | Out-Null
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false
    Push-Location -LiteralPath $Directory
    try { & $tar -xf $Archive -C $Into } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "could not unpack $Archive" }
  }

  function Move-Directory($From, $To) {
    for ($attempt = 1; ; $attempt++) {
      try {
        [IO.Directory]::Move($From, $To)
        return
      } catch {
        if ($attempt -ge 20) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
  }

  function Install-Directory($New, $Target) {
    $old = $null
    if (Test-Path -LiteralPath $Target) {
      $old = "$Staging\old-$([IO.Path]::GetFileName($Target))"
      try { Move-Directory $Target $old } catch {
        throw "could not move $Target aside; close every running jsh and try again ($($_.Exception.Message))"
      }
    }
    try { Move-Directory $New $Target } catch {
      if ($old) { Move-Directory $old $Target }
      throw "could not move the new files into $Target ($($_.Exception.Message))"
    }
  }

  function Get-Architecture {
    $machine = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
    $cpu = (Get-ItemProperty -LiteralPath $machine -ErrorAction SilentlyContinue).PROCESSOR_ARCHITECTURE
    if (-not $cpu) { $cpu = $env:PROCESSOR_ARCHITECTURE }
    switch ($cpu) {
      'AMD64' { 'x64' }
      'ARM64' { 'arm64' }
      default { throw "unsupported CPU: $cpu (nodejs.org builds Node $NodeMajor for x64 and arm64 here)" }
    }
  }

  function Install-Node {
    $arch = Get-Architecture
    $sums = "$NodeDist/latest-v$NodeMajor.x/SHASUMS256.txt"
    try { Invoke-Download $sums "$Staging\SHASUMS256.txt" } catch {
      throw "could not download $sums ($($_.Exception.Message))"
    }
    $line = [IO.File]::ReadAllLines("$Staging\SHASUMS256.txt") |
      Where-Object { $_ -cmatch "^[0-9a-f]{64}  node-v$NodeMajor\.\d+\.\d+-win-$arch\.zip$" } |
      Select-Object -First 1
    if (-not $line) { throw "no Node $NodeMajor build for win-$arch in $sums" }
    $sum, $file = $line -split '  '
    $name = $file.Substring(0, $file.Length - 4)
    $nodeVersion = $name.Split('-')[1]
    $exe = "$JshHome\node\node.exe"

    if ((Test-Path -LiteralPath $exe) -and (Get-NodeVersion $exe) -eq $nodeVersion) {
      Say "Node $nodeVersion is up to date in $JshHome\node"
      return $exe
    }

    Say "downloading Node $nodeVersion (win-$arch) from nodejs.org"
    $url = "$NodeDist/$nodeVersion/$file"
    try { Invoke-Download $url "$Staging\$file" } catch {
      throw "could not download $url ($($_.Exception.Message))"
    }
    $got = (Get-FileHash -LiteralPath "$Staging\$file" -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -cne $sum) { throw "${file}: sha256 is $got, SHASUMS256.txt says $sum" }
    Say "verified $file against SHASUMS256.txt"
    Expand-Download $Staging $file 'node'
    $new = "$Staging\node\$name"
    if ((Get-NodeVersion "$new\node.exe") -ne $nodeVersion) {
      throw 'the downloaded Node does not run on this system'
    }
    Install-Directory $new "$JshHome\node"
    Say "installed Node $nodeVersion in $JshHome\node"
    $exe
  }

  function Select-Node {
    if (Test-Path -LiteralPath "$JshHome\node\node.exe") { return Install-Node }
    $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) {
      $path = Get-FullPath $found.Path
      $nodeVersion = Get-NodeVersion $path
      if (Test-NodeVersion $nodeVersion) {
        Say "using Node $nodeVersion at $path"
        return $path
      }
      if (-not $nodeVersion) { $nodeVersion = '(unknown version)' }
      Say "Node $nodeVersion at $path is too old; jsh needs Node $NodeMajor or later"
    } else {
      Say "Node.js is not on PATH; jsh needs Node $NodeMajor or later"
    }
    if (-not (Test-Terminal)) {
      Write-Host (Get-NodeHelp)
      throw 'no terminal to ask on, so Node was not installed'
    }
    if (-not (Confirm-Yes "Download Node $NodeMajor LTS from nodejs.org into $JshHome\node (for jsh only, no admin rights)?")) {
      Write-Host (Get-NodeHelp)
      throw 'Node was not installed'
    }
    Install-Node
  }

  function Assert-Integrity($Value) {
    if ($Value -cmatch '^([a-z0-9]+)-' -and $Matches[1] -cne 'sha512') {
      throw "-Integrity takes a sha512- value, not $($Matches[1])-: $Value"
    }
    if ($Value -cnotmatch '^sha512-[A-Za-z0-9+/]{86}==\z') {
      throw "-Integrity is not a sha512 SRI (sha512- and 88 base64 characters): $Value"
    }
  }

  function Get-Integrity($File) {
    $sha512 = [Security.Cryptography.SHA512]::Create()
    $stream = [IO.File]::OpenRead($File)
    try { 'sha512-' + [Convert]::ToBase64String($sha512.ComputeHash($stream)) } finally {
      $stream.Dispose()
      $sha512.Dispose()
    }
  }

  function Install-Package($Node, $Wanted, $Pin) {
    $url = "$Registry/$Package/$([Uri]::EscapeDataString($Wanted))"
    try { Invoke-Download $url "$Staging\meta.json" } catch {
      throw "could not get $Package@$Wanted from $Registry (is $Wanted a published version?) ($($_.Exception.Message))"
    }
    $meta = [IO.File]::ReadAllText("$Staging\meta.json") | ConvertFrom-Json
    $published = [string]$meta.version
    $tarball = [string]$meta.dist.tarball
    $sri = ([string]$meta.dist.integrity) -split '\s+' | Where-Object { $_ -clike 'sha512-*' } | Select-Object -First 1
    if (-not $published -or $tarball -cnotlike 'https://*' -or -not $sri) {
      throw "unexpected registry metadata for $Package@$Wanted"
    }
    if ($Pin -and $sri -cne $Pin) {
      throw "the registry's integrity for $Package@$published is $sri, -Integrity says $Pin"
    }

    Say "downloading $Package@$published"
    try { Invoke-Download $tarball "$Staging\jsh.tgz" } catch {
      throw "could not download $tarball ($($_.Exception.Message))"
    }
    $got = Get-Integrity "$Staging\jsh.tgz"
    if ($got -cne $sri) {
      throw "the $Package@$published tarball's integrity is $got, the registry says $sri"
    }
    if ($Pin) { Say "verified the tarball against -Integrity and the registry's sha512" }
    else { Say "verified the tarball against the registry's sha512" }

    Expand-Download $Staging 'jsh.tgz' 'pkg'
    $new = "$Staging\pkg\package"
    if (-not (Test-Path -LiteralPath "$new\dist\host\jsh.mjs")) {
      throw "the $Package@$published tarball has no dist/host/jsh.mjs"
    }
    $said = Get-NativeOutput $Node @("$new\dist\host\jsh.mjs", '--version')
    if ($said -cne $published) { throw "the new jsh does not run (jsh --version said: $said)" }

    New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($PackageDir)) | Out-Null
    Install-Directory $new $PackageDir
    Say "installed $Package@$published in $PackageDir"
  }

  function Test-Ours($Directory) {
    $file = "$Directory\.installed-by"
    (Test-Path -LiteralPath $file -PathType Leaf) -and ([IO.File]::ReadAllText($file).Trim() -ceq $Marker)
  }

  function Test-OurShim($File) {
    (Test-Path -LiteralPath $File -PathType Leaf) -and
      [IO.File]::ReadAllText($File) -cmatch "(?m)^(rem|#) jsh, written by $([regex]::Escape($Marker)) "
  }

  function Assert-Shims {
    foreach ($shim in $Shims) {
      if ((Test-Path -LiteralPath $shim) -and -not (Test-OurShim $shim)) {
        throw "$shim exists and was not written by this installer; remove it or set JSH_BIN_DIR"
      }
    }
  }

  function ConvertTo-BatchPath($Path) {
    $prefix = ''
    if ($Path -match '[^\x20-\x7e]' -and [IO.Path]::GetPathRoot($Path) -eq [IO.Path]::GetPathRoot($BinDir)) {
      $from = $BinDir.TrimEnd('\').Split('\')
      $to = $Path.Split('\')
      $same = 0
      while ($same -lt $from.Length -and $same -lt $to.Length - 1 -and $from[$same] -eq $to[$same]) { $same++ }
      $prefix = '%~dp0' + ('..\' * ($from.Length - $same))
      $Path = $to[$same..($to.Length - 1)] -join '\'
    }
    $prefix + $Path.Replace('%', '%%')
  }

  function ConvertTo-Quoted($Text) {
    "'" + [Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Text) + "'"
  }

  function Get-ScriptPolicy {
    $saved = $env:PSExecutionPolicyPreference
    $env:PSExecutionPolicyPreference = $null
    try {
      Get-NativeOutput "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" @(
        '-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy')
    } finally { $env:PSExecutionPolicyPreference = $saved }
  }

  function Write-Shims($Node) {
    Assert-Shims
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    $cmd, $ps1 = $Shims
    $script = "$PackageDir\dist\host\jsh.mjs"

    $paths = @(
      "set `"jsh_node=$(ConvertTo-BatchPath $Node)`""
      "set `"jsh_script=$(ConvertTo-BatchPath $script)`""
    )
    if ("$paths" -match '[^\x20-\x7e]') {
      $paths = @(
        'set "jsh_cp="'
        'for /f "tokens=2 delims=:." %%a in (''"%SystemRoot%\System32\chcp.com"'') do set /a "jsh_cp=%%a" 2>nul'
        '"%SystemRoot%\System32\chcp.com" 65001 >nul'
      ) + $paths + 'if defined jsh_cp "%SystemRoot%\System32\chcp.com" %jsh_cp% >nul'
    }
    $lines = @(
      '@echo off'
      "rem jsh, written by $Marker ($InstallUrl)."
      'rem Re-run it to upgrade; add -Uninstall to remove jsh.'
      'setlocal DisableDelayedExpansion'
    ) + $paths + @(
      'if not exist "%jsh_node%" goto missing'
      '"%jsh_node%" "%jsh_script%" %*'
      'exit /b %ERRORLEVEL%'
      ':missing'
      ">&2 echo jsh: `"%jsh_node%`" is gone; re-run the installer: irm $InstallUrl ^| iex"
      'exit /b 127'
    )
    [IO.File]::WriteAllText($cmd, ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding $false))
    Say "wrote $cmd"

    $policy = Get-ScriptPolicy
    if (@('RemoteSigned', 'Unrestricted', 'Bypass') -notcontains $policy) {
      if (Test-Path -LiteralPath $ps1) { Remove-Item -LiteralPath $ps1 -Force }
      Say "no jsh.ps1: the execution policy here ($policy) refuses scripts, so PowerShell runs jsh.cmd"
      return
    }
    $lines = @(
      "# jsh, written by $Marker ($InstallUrl)."
      '# Re-run it to upgrade; add -Uninstall to remove jsh.'
      "`$node = $(ConvertTo-Quoted $Node)"
      'if (-not (Test-Path -LiteralPath $node)) {'
      "  [Console]::Error.WriteLine(`"jsh: `$node is gone; re-run the installer: irm $InstallUrl | iex`")"
      '  exit 127'
      '}'
      "`$script = $(ConvertTo-Quoted $script)"
      'if ($MyInvocation.ExpectingInput) { $input | & $node $script @args } else { & $node $script @args }'
      'exit $LASTEXITCODE'
    )
    [IO.File]::WriteAllText($ps1, ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding $true))
    Say "wrote $ps1"
  }

  function Test-PathEntry($List, $Directory) {
    foreach ($entry in "$List".Split(';')) {
      $full = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"')).TrimEnd('\')
      if ($full -eq $Directory) { return $true }
    }
    $false
  }

  function Remove-PathEntry($List, $Directory) {
    @($List.Split(';') | Where-Object { -not (Test-PathEntry $_ $Directory) }) -join ';'
  }

  function Get-UserPath {
    (Get-Item -LiteralPath $EnvironmentKey).GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  }

  function Set-UserPath($Value) {
    $key = Get-Item -LiteralPath $EnvironmentKey
    $kind = 'ExpandString'
    if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }
    Set-ItemProperty -LiteralPath $EnvironmentKey -Name Path -Value $Value -Type $kind
    [Environment]::SetEnvironmentVariable('JSH_INSTALLER_PATH_CHANGED', $null, 'User')
  }

  function Add-ToPath {
    if (Test-PathEntry $env:Path $BinDir) {
      $first = Get-Command jsh -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($first -and $Shims -notcontains $first.Path) {
        Write-Warning "jsh: $($first.Path) comes before $BinDir on PATH (an npm install?); remove it or put $BinDir first"
      }
      return
    }
    if (Test-PathEntry (Get-UserPath) $BinDir) {
      Say "your user PATH already has $BinDir; open a new terminal to use it"
      return
    }
    Say "$BinDir is not on PATH"
    if ($BinDir -notmatch '[;%]' -and (Test-Terminal) -and (Confirm-Yes "Add it to your user PATH?")) {
      [IO.File]::AppendAllText($PathRecord, "$BinDir`r`n")
      $rest = Get-UserPath
      if ($rest) { Set-UserPath "$BinDir;$rest" } else { Set-UserPath $BinDir }
      $env:Path = "$BinDir;$env:Path"
      Say "added $BinDir to your user PATH; it works here and in new terminals"
    } else {
      Say 'to use jsh, add this directory to PATH:'
      Write-Host "  $BinDir"
    }
  }

  function Remove-FromPath {
    if (-not (Test-Path -LiteralPath $PathRecord)) { return }
    foreach ($added in [IO.File]::ReadAllLines($PathRecord)) {
      $path = Get-UserPath
      if (Test-PathEntry $path $added) {
        Set-UserPath (Remove-PathEntry $path $added)
        Say "removed $added from your user PATH"
      }
      $env:Path = Remove-PathEntry $env:Path $added
    }
  }

  function Remove-Jsh {
    if (Test-Path -LiteralPath $JshHome) {
      if (-not (Test-Ours $JshHome)) { throw "$JshHome was not created by this installer; not removing it" }
      Remove-FromPath
    }
    foreach ($shim in $Shims) {
      if (Test-OurShim $shim) {
        Remove-Item -LiteralPath $shim -Force
        Say "removed $shim"
      } elseif (Test-Path -LiteralPath $shim) {
        if ($shim.StartsWith("$JshHome\", 'OrdinalIgnoreCase')) {
          throw "$shim was not written by this installer; move it away and try again"
        }
        Write-Warning "jsh: $shim was not written by this installer; left alone"
      }
    }
    if (Test-Path -LiteralPath $JshHome) {
      try {
        Get-ChildItem -LiteralPath $JshHome -Force | Where-Object { $_.Name -ne '.installed-by' } |
          Remove-Item -Recurse -Force
        Remove-Item -LiteralPath $JshHome -Recurse -Force
      } catch {
        throw "could not remove all of $JshHome; close every running jsh and try again ($($_.Exception.Message))"
      }
      Say "removed $JshHome"
    }
    if (Test-PathEntry (Get-UserPath) $BinDir) {
      Say "your user PATH still has $BinDir, which this installer did not add; you can remove it"
    }
    Say 'jsh is uninstalled'
  }

  function Install-Jsh($Wanted, $Pin) {
    Assert-Shims
    $newHome = -not (Test-Path -LiteralPath $JshHome)
    if (-not $newHome -and -not (Test-Ours $JshHome) -and (Get-ChildItem -LiteralPath $JshHome -Force | Select-Object -First 1)) {
      throw "$JshHome exists and was not created by this installer; remove it or set JSH_HOME"
    }
    $done = $false
    $Staging = "$JshHome\.tmp-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
    try {
      New-Item -ItemType Directory -Force -Path $JshHome | Out-Null
      [IO.File]::WriteAllText("$JshHome\.installed-by", "$Marker`r`n")
      New-Item -ItemType Directory -Path $Staging | Out-Null
      $node = Select-Node
      Install-Package $node $Wanted $Pin
      Write-Shims $node
      $done = $true
    } finally {
      Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue
      if ($newHome -and -not $done) { Remove-Item -LiteralPath $JshHome -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Add-ToPath
    Write-Host ''
    Write-Host "$($Shims[0]) --version: $(Get-NativeOutput $Shims[0] @('--version'))"
    Say 'run a script with: jsh script.jsh'
  }

  $protocols = [Net.ServicePointManager]::SecurityProtocol
  try {
    if ($Help) {
      Write-Host (Get-Usage)
      return
    }
    if ($env:OS -ne 'Windows_NT') {
      throw 'this installer is for Windows; on macOS and Linux use install.sh'
    }
    if ([int]$protocols -ne 0) {
      [Net.ServicePointManager]::SecurityProtocol = $protocols -bor [Net.SecurityProtocolType]::Tls12
    }

    $pin = ''
    if ($Bound.ContainsKey('Integrity') -or (Test-Path -LiteralPath Env:JSH_INTEGRITY)) {
      $pin = if ($Bound.ContainsKey('Integrity')) { $Integrity } else { $env:JSH_INTEGRITY }
      Assert-Integrity $pin
    }
    $wanted = @($Version, $env:JSH_VERSION, 'latest') | Where-Object { $_ } | Select-Object -First 1
    $wanted = $wanted -creplace '^v', ''

    if (-not $env:JSH_HOME -and -not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set' }
    $JshHome = Get-FullPath $(if ($env:JSH_HOME) { $env:JSH_HOME } else { "$env:LOCALAPPDATA\jsh" })
    $BinDir = Get-FullPath $(if ($env:JSH_BIN_DIR) { $env:JSH_BIN_DIR } else { "$JshHome\bin" })
    $shared = @($env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:SystemRoot, $env:ProgramFiles)
    if ($JshHome.Length -le 3 -or $shared -contains $JshHome) {
      throw "JSH_HOME must be a directory of its own, not $JshHome"
    }
    $PackageDir = "$JshHome\lib\node_modules\$($Package.Replace('/', '\'))"
    $PathRecord = "$JshHome\.path-entry"
    $Shims = @("$BinDir\jsh.cmd", "$BinDir\jsh.ps1")

    if ($Uninstall) { Remove-Jsh } else { Install-Jsh $wanted $pin }
  } catch {
    $Host.UI.WriteErrorLine("jsh: error: $($_.Exception.Message)")
    throw 'jsh: the installer stopped'
  } finally {
    [Net.ServicePointManager]::SecurityProtocol = $protocols
  }
} $PSBoundParameters
