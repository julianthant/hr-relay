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
    $app = Start-Process "$install\Relay.exe" -WorkingDirectory $install -PassThru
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
                    if (Test-Path "$data\.tracker\data\profiles\*\state.db" -PathType Leaf) { exit 0 }
                }
            }
            Start-Sleep -Milliseconds 500
        }
        exit $stage
    } finally {
        if (!$app.HasExited) { $app.Kill($true) }
        $app.WaitForExit()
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
        [Console]::Error.WriteLine("Setup probe command=$command length=$($command.Length) workingDirectory=$($launch.WorkingDirectory)")
        [Console]::Error.WriteLine("user=$($credential.UserName) loadUserProfile=$($launch.LoadUserProfile) useNewEnvironment=$($launch.UseNewEnvironment)")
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
