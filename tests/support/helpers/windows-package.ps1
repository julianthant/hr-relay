param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_JOB -ne 'windows-setup') {
    throw 'Setup proof requires the disposable hosted Windows job'
}

$mt = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\mt.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1
$manifest = [IO.Path]::GetTempFileName()
try {
    & $mt.FullName -nologo "-inputresource:$Setup;#1" "-out:$manifest"
    if ($LASTEXITCODE -ne 0) { throw 'Cannot extract Setup manifest' }
    $level = Select-Xml -Path $manifest -XPath "//*[local-name()='requestedExecutionLevel']"
    if ($level.Count -ne 1 -or $level.Node.level -ne 'asInvoker') { throw 'Setup must run asInvoker' }
} finally {
    Remove-Item -LiteralPath $manifest -Force
}

$probe = {
    $ErrorActionPreference = 'Stop'
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 10 }
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    $profileRoot = [Environment]::GetFolderPath('UserProfile')
    if (!$profileRoot -or $local -ne "$profileRoot\AppData\Local" -or (Split-Path $profileRoot -Leaf) -ne $principal.Identity.Name.Split('\')[-1]) { exit 11 }
    $env:LOCALAPPDATA = $local
    $env:USERPROFILE = $profileRoot
    $env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
    $env:TEMP = $env:TMP = Join-Path $local 'Temp'
    $null = New-Item -ItemType Directory -Force -Path $env:TEMP
    $env:NODE_OPTIONS = $null
    $install = Join-Path $local 'Programs\Relay'
    $data = Join-Path $local 'Relay'
    if ((Test-Path $install) -or (Test-Path $data)) { exit 12 }
    $setupPath = Join-Path $PSScriptRoot 'Setup.exe'
    foreach ($file in @($PSCommandPath, $setupPath)) {
        [IO.File]::OpenRead($file).Dispose()
        try { [IO.File]::Open($file, 'Open', 'Write', 'ReadWrite').Dispose() }
        catch [UnauthorizedAccessException] { continue }
        exit 19
    }
    $installer = Start-Process $setupPath -ArgumentList '/S' -WorkingDirectory $env:TEMP -PassThru -Wait
    if ($installer.ExitCode -ne 0) { exit 13 }
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
        Where-Object { $_.UninstallString -like "*$install\*" }
    if (@($entry).Count -ne 1) { exit 14 }
    function Protect-Text([string]$text) {
        if ($text -match '(?:token|key|passw\w*|secret|credential|authorization|cookie)["'']?\s*[=:]|bearer\s|-----BEGIN|-----END') { return '[redacted]' }
        $text = $text -replace [regex]::Escape($profileRoot), '[profile]' -replace [regex]::Escape((Split-Path $profileRoot -Leaf)), '[user]'
        $text = $text -replace '[a-z]:[\\/]+Users[\\/]+[^\\/]+', '[profile]'
        $text = $text -replace '(?=[a-z_+/=-]*[0-9])[a-z0-9_+/=-]{24,}', '[redacted]' -replace '[\x00-\x1f]', ' '
        return $text.Substring(0, [Math]::Min(320, $text.Length))
    }
    if ((Protect-Text "$profileRoot $($principal.Identity.Name.Split('\')[-1])") -ne '[profile] [user]' -or
        (Protect-Text 'token=sample') -ne '[redacted]' -or (Protect-Text 'key=sample') -ne '[redacted]') {
        throw 'Unsafe Setup diagnostics'
    }
    if ((Protect-Text '3f9c1d7ab2e84c60915df7a2') -ne '[redacted]' -or (Protect-Text 'windows-root-protected-process') -ne 'windows-root-protected-process') {
        throw 'Setup diagnostics hide failure codes'
    }
    foreach ($line in @(
        'backend failed: STORAGE_FIXED_LAYOUT_REFUSED: The app data location could not be verified. Startup stopped; data is kept.',
        'backend cause: FixedLayoutRefusedError STORAGE_FIXED_LAYOUT_REFUSED',
        'backend cause: Error fixed-layout-directory-unsafe',
        'backend cause: Error ERR_MODULE_NOT_FOUND'
    )) {
        if ((Protect-Text $line) -cne $line) { throw 'Setup diagnostics hide backend failure details' }
    }
    function Save-Diagnostics {
        $snapshot = [ordered]@{ logExists = $null; logBytes = $null; tail = @(); children = @(); title = $null }
        try {
            $snapshot.logExists = Test-Path -LiteralPath $log -PathType Leaf
            if ($snapshot.logExists) {
                $snapshot.logBytes = (Get-Item -LiteralPath $log).Length
                $snapshot.tail = @(Get-Content -LiteralPath $log -Tail 12 | ForEach-Object { Protect-Text $_ })
            }
        } catch { $snapshot.logError = $_.Exception.GetType().Name }
        try {
            $app.Refresh()
            if ($app.HasExited) { $snapshot.exitCode = $app.ExitCode }
            else { $snapshot.title = Protect-Text $app.MainWindowTitle }
            $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id)" -Property Name,ProcessId
            foreach ($child in $children) {
                $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
                $snapshot.children += @{ name = Protect-Text $child.Name; title = Protect-Text $process.MainWindowTitle }
            }
        } catch { $snapshot.processError = $_.Exception.GetType().Name }
        try {
            $snapshot.tracker = Test-Path -LiteralPath "$data\.tracker"
            $snapshot.installation = Test-Path -LiteralPath "$data\.tracker\control\installation.json"
        }
        catch { $snapshot.trackerError = $_.Exception.GetType().Name }
        [IO.File]::WriteAllText("$PSScriptRoot\diagnostics.json", ($snapshot | ConvertTo-Json -Compress -Depth 4))
    }
    $app = Start-Process "$install\Relay.exe" -WorkingDirectory $install -PassThru
    $passed = $false
    try {
        $log = "$data\electron\backend.log"
        $stage = 18
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        while ($deadline.ElapsedMilliseconds -lt 60000) {
            if ($app.HasExited) { exit 15 }
            if ((Test-Path $log) -and (Select-String -Path $log -Pattern '^dashboard BFF listening on 127\.0\.0\.1:\d+')) {
                $stage = 16
                $node = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id) AND Name = 'node.exe'"
                if (@($node).Count -eq 1 -and (Get-Process -Id $node.ProcessId).Path -eq "$install\resources\node\node.exe") {
                    $stage = 17
                    if (Test-Path "$data\.tracker\data\profiles\*\state.db" -PathType Leaf) { $passed = $true; exit 0 }
                }
            }
            Start-Sleep -Milliseconds 500
        }
        exit $stage
    } finally {
        try {
            if (!$passed) { Save-Diagnostics }
        } catch {
            [Console]::Error.WriteLine("Setup diagnostics unavailable: $($_.Exception.GetType().Name)")
        } finally {
            if (!$app.HasExited) { $app.Kill($true) }
            $app.WaitForExit()
        }
    }
}

function Remove-ProbeProfile([string]$sid) {
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    while ($deadline.ElapsedMilliseconds -lt 15000) {
        $profile = Get-CimInstance Win32_UserProfile -Filter "SID = '$sid'"
        if ($null -eq $profile) { return }
        if ($profile.Loaded -eq $false) {
            try {
                Remove-CimInstance -InputObject $profile
                return
            } catch [Microsoft.Management.Infrastructure.CimException] {
                if ($_.Exception.HResult -ne 0x80070020 -and $_.FullyQualifiedErrorId -notmatch '^(?:HRESULT 0x80070020|Windows System Error 32),') { throw }
            }
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'Disposable Setup profile remained loaded or locked for 15 seconds'
}

$name = 'Relay' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$password = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    $directory = New-Item -ItemType Directory -Path "$env:ProgramData\$name"
    $acl = Get-Acl -LiteralPath $directory.FullName
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user.SID, 'ReadAndExecute', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($directory, $acl)
    Copy-Item -LiteralPath $Setup -Destination "$directory\Setup.exe"
    Set-Content -LiteralPath "$directory\probe.ps1" -Value $probe.ToString() -Encoding utf8
    $diagnostics = New-Item -ItemType File -Path "$directory\diagnostics.json"
    $fileAcl = Get-Acl -LiteralPath $diagnostics.FullName
    $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user.SID, 'Write', 'Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($diagnostics, $fileAcl)
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $launch = @{
        FilePath = "$PSHOME\pwsh.exe"
        Credential = $credential
        LoadUserProfile = $true
        UseNewEnvironment = $true
        WorkingDirectory = $directory.FullName
        ArgumentList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', '.\probe.ps1')
    }
    $command = '"{0}" {1}' -f $launch.FilePath, ($launch.ArgumentList -join ' ')
    try {
        if ($command.Length -ge 1024) { throw 'Setup probe exceeds the credentialed command line limit' }
        $result = Start-Process @launch -Wait -PassThru
        if ($result.ExitCode -ne 0) { throw "Standard user Setup proof failed at stage $($result.ExitCode)" }
    } catch {
        [Console]::Error.WriteLine("Setup probe command=$command length=$($command.Length) workingDirectory=$env:ProgramData\[user]")
        [Console]::Error.WriteLine("user=[local]\[user] loadUserProfile=$($launch.LoadUserProfile) useNewEnvironment=$($launch.UseNewEnvironment)")
        $details = [IO.File]::ReadAllText($diagnostics.FullName)
        if (!$details) { $details = 'snapshot unavailable' }
        [Console]::Error.WriteLine("Setup diagnostics: $details")
        throw
    }
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (Test-Path "$root\Relay") { throw 'Unexpected machine installation' }
    }
    foreach ($key in @('HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
        if (Get-ItemProperty "$key\Microsoft\Windows\CurrentVersion\Uninstall\*" | Where-Object { $_.DisplayName -match '^Relay( |$)' }) {
            throw 'Unexpected machine uninstall entry'
        }
    }
} finally {
    $failures = @()
    foreach ($cleanup in @(
        { Remove-ProbeProfile $user.SID.Value }
        { Remove-LocalUser -SID $user.SID }
        { if ($directory) { Remove-Item -LiteralPath $directory.FullName -Recurse -Force } }
    )) {
        try { & $cleanup } catch { $failures += $_.Exception }
    }
    if ($failures.Count) { throw [AggregateException]::new('Setup proof cleanup failed', [Exception[]]$failures) }
}
