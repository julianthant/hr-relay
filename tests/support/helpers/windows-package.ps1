param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_JOB -ne 'windows') {
    throw 'Setup proof requires the disposable hosted Windows job'
}

$mt = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\mt.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1
$manifest = Join-Path $env:TEMP 'setup.manifest'
& $mt.FullName -nologo "-inputresource:$Setup;#1" "-out:$manifest"
if ($LASTEXITCODE -ne 0) { throw 'Cannot extract Setup manifest' }
$level = Select-Xml -Path $manifest -XPath "//*[local-name()='requestedExecutionLevel']"
if ($level.Count -ne 1 -or $level.Node.level -ne 'asInvoker') { throw 'Setup must run asInvoker' }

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
    $installer = Start-Process '.\Setup.exe' -ArgumentList '/S' -PassThru -Wait
    if ($installer.ExitCode -ne 0) { exit 13 }
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
        Where-Object { $_.UninstallString -like "*$install\*" }
    if (@($entry).Count -ne 1) { exit 14 }
    $app = Start-Process "$install\Relay.exe" -PassThru
    try {
        $log = "$data\electron\backend.log"
        for ($i = 0; $i -lt 120; $i++) {
            if ($app.HasExited) { exit 15 }
            if ((Test-Path $log) -and (Select-String -Path $log -Pattern '^dashboard BFF listening on 127\.0\.0\.1:\d+')) {
                $node = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id) AND Name = 'node.exe'"
                if (@($node).Count -ne 1 -or (Get-Process -Id $node.ProcessId).Path -ne "$install\resources\node\node.exe") { exit 16 }
                if (!(Get-ChildItem $data -Force -Recurse -File -Filter state.db)) { exit 17 }
                exit 0
            }
            Start-Sleep -Milliseconds 500
        }
        exit 18
    } finally {
        if (!$app.HasExited) { $app.Kill() }
    }
}

$name = 'Relay' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$password = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    $directory = New-Item -ItemType Directory -Path "$env:PUBLIC\$name"
    Copy-Item -LiteralPath $Setup -Destination "$directory\Setup.exe"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe.ToString()))
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $launch = @{
        FilePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        Credential = $credential
        LoadUserProfile = $true
        WorkingDirectory = $directory.FullName
        ArgumentList = @('-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded)
    }
    $result = Start-Process @launch -Wait -PassThru
    if ($result.ExitCode -ne 0) { throw "Standard user Setup proof failed at stage $($result.ExitCode)" }
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (Test-Path "$root\Relay") { throw 'Unexpected machine installation' }
    }
    foreach ($key in @('HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
        if (Get-ItemProperty "$key\Microsoft\Windows\CurrentVersion\Uninstall\*" | Where-Object { $_.DisplayName -match '^Relay( |$)' }) {
            throw 'Unexpected machine uninstall entry'
        }
    }
} finally {
    Remove-LocalUser -SID $user.SID
    if ($directory) { Remove-Item -LiteralPath $directory.FullName -Recurse -Force }
}
