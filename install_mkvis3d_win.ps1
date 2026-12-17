<#
.SYNOPSIS
  Install or update mkvis3d (OpenBiomech) on Windows 10/11.

.DESCRIPTION
  1. checks git (offers to install it with winget) and uv (installs it from astral.sh)
  2. clones mkvis3d (or updates the clone) and runs `uv sync`
  3. creates the `mkvis3d` command (mkvis3d.cmd) and a Start Menu shortcut
  No administrator rights; nothing is written outside your user profile and the
  install folder. Run it again to update. Remove it with uninstall_mkvis3d_win.ps1.

  One line (Windows PowerShell 5.1 or PowerShell 7):
    irm https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d_win.ps1 | iex

  With options, download first, then run the file:
    $i = Join-Path $env:TEMP 'install_mkvis3d_win.ps1'
    Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d_win.ps1' -OutFile $i -UseBasicParsing
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $i -UserProfile

  Through `irm | iex` options cannot be passed; use the environment variables
  MKVIS3D_DIR, MKVIS3D_REF, MKVIS3D_REPO, MKVIS3D_YES=1 and MKVIS3D_DRY_RUN=1 instead.

.PARAMETER Dir      Install folder (default .\mkvis3d).
.PARAMETER UserProfile  Install to %USERPROFILE%\mkvis3d.
.PARAMETER Ref      Branch or tag to install (default main).
.PARAMETER Repo     Repository to clone.
.PARAMETER Dev      Also install the developer tools (pytest, ruff, ty, selenium).
.PARAMETER NoLauncher  Skip the command and the Start Menu shortcut.
.PARAMETER DryRun   Print what would happen and change nothing.
.PARAMETER Yes      Never ask questions.
#>
param(
    [string]$Dir = $env:MKVIS3D_DIR,
    [switch]$UserProfile,
    [string]$Ref = $(if ($env:MKVIS3D_REF) { $env:MKVIS3D_REF } else { 'main' }),
    [string]$Repo = $(if ($env:MKVIS3D_REPO) { $env:MKVIS3D_REPO } else { 'https://github.com/vaila-multimodaltoolbox/mkvis3d' }),
    [switch]$Dev,
    [switch]$NoLauncher,
    [switch]$DryRun,
    [switch]$Yes
)

# Never `exit` here: under `irm | iex` it would close the user's terminal.
function Install-Mkvis3d {
    $ErrorActionPreference = 'Stop'
    $assumeYes = $Yes.IsPresent -or ($env:MKVIS3D_YES -eq '1')
    $dry = $DryRun.IsPresent -or ($env:MKVIS3D_DRY_RUN -eq '1')
    $interactive = (-not $assumeYes) -and (-not $dry) -and [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }

    function Say($m) { Write-Host $m }
    function Step($m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
    function Have($n) { [bool](Get-Command $n -ErrorAction SilentlyContinue) }
    function Test-Mkvis3dClone($p) {
        $f = Join-Path $p 'pyproject.toml'
        (Test-Path -LiteralPath $f) -and (Select-String -LiteralPath $f -Pattern '^name = "mkvis3d"' -Quiet)
    }
    function Refresh-Path {
        $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $user = [Environment]::GetEnvironmentVariable('Path', 'User')
        $env:Path = "$user;$machine;$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin"
    }

    Say "============================================================"
    Say "mkvis3d (OpenBiomech) - install / update  [windows]"
    Say "============================================================"
    if ($dry) { Say "Dry run: nothing will be downloaded, written or changed." }

    # 1. Where to install
    Step "Install location"
    $target = $Dir
    if (-not $target) {
        if ($UserProfile) { $target = Join-Path $env:USERPROFILE 'mkvis3d' }
        elseif (Test-Mkvis3dClone (Get-Location).Path) {
            $target = (Get-Location).Path
            Say "Running inside a mkvis3d clone: updating it in place."
        }
        elseif ($interactive) {
            Say "  [1] Portable: $((Get-Location).Path)\mkvis3d   (default)"
            Say "  [2] User profile: $env:USERPROFILE\mkvis3d"
            $choice = Read-Host "Choose [1/2]"
            if ($choice -eq '2') { $target = Join-Path $env:USERPROFILE 'mkvis3d' }
            else { $target = Join-Path (Get-Location).Path 'mkvis3d' }
        }
        else { $target = Join-Path (Get-Location).Path 'mkvis3d' }
    }
    $target = [System.IO.Path]::GetFullPath($(if ([System.IO.Path]::IsPathRooted($target)) { $target } else { Join-Path (Get-Location).Path $target }))
    Say "Folder: $target"
    Say "Source: $Repo ($Ref)"
    if ((Test-Path -LiteralPath $target) -and -not (Test-Mkvis3dClone $target)) {
        $isEmpty = (Test-Path -LiteralPath $target -PathType Container) -and -not (Get-ChildItem -LiteralPath $target -Force | Select-Object -First 1)
        if (-not $isEmpty) { throw "$target exists and is not a mkvis3d clone. Choose another folder with -Dir." }
    }

    # 2. Prerequisites
    Step "Checking git"
    if (-not (Have 'git')) {
        if ((Have 'winget') -and -not $dry) {
            $ok = $assumeYes
            if ($interactive) { $ok = ((Read-Host "git is missing. Install it with winget now? [Y/n]") -notmatch '^[nN]') }
            if ($ok) {
                winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements
                Refresh-Path
            }
        }
        if (-not (Have 'git')) {
            if ($dry) { Say "[dry-run] git is missing: it would be installed with winget" }
            else { throw "git is missing. Install it from https://git-scm.com/download/win, open a new PowerShell window and run this again." }
        }
    }
    if (Have 'git') { Say "git: $(git --version)" }

    Step "Checking uv"
    Refresh-Path
    if (Have 'uv') { Say "uv: $(uv --version)" }
    else {
        Say "uv (the Python package manager used by mkvis3d) is not installed."
        if ($interactive -and ((Read-Host "Install it now from astral.sh? [Y/n]") -match '^[nN]')) {
            throw "uv is required. Install it from https://docs.astral.sh/uv/ and run this again."
        }
        if ($dry) { Say "[dry-run] download https://astral.sh/uv/install.ps1 and run it" }
        else {
            Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression
            Refresh-Path
            if (-not (Have 'uv')) { throw "uv was installed but is not on PATH yet. Open a new PowerShell window and run this again." }
            Say "uv: $(uv --version)"
        }
    }

    # 3. Get the code
    Step "Getting mkvis3d"
    if (Test-Mkvis3dClone $target) {
        if ($dry) { Say "[dry-run] update $target to $Ref (git pull --ff-only)" }
        elseif (Test-Path -LiteralPath (Join-Path $target '.git')) {
            $dirty = git -C $target status --porcelain --untracked-files=no
            if ($dirty) { Say "Local changes found in ${target}: skipping the update so nothing is lost." }
            else {
                git -C $target fetch --quiet origin $Ref
                git -C $target checkout --quiet $Ref 2>$null
                if ($LASTEXITCODE -ne 0) { git -C $target checkout --quiet -B $Ref FETCH_HEAD }
                git -C $target pull --ff-only --quiet origin $Ref
                if ($LASTEXITCODE -ne 0) { Say "Could not fast-forward; keeping the current version." }
                else { Say "Updated to $(git -C $target rev-parse --short HEAD)." }
            }
        }
        else { Say "$target is not a git clone (copied sources?): leaving the code as it is." }
    }
    elseif ($dry) { Say "[dry-run] git clone --depth 1 --branch $Ref $Repo $target" }
    else {
        git clone --depth 1 --branch $Ref $Repo $target
        if ($LASTEXITCODE -ne 0) { throw "git clone failed (check the repository URL and branch '$Ref')." }
    }

    # 4. Python environment
    Step "Installing the Python environment (uv sync)"
    $syncArgs = @('sync'); if (-not $Dev) { $syncArgs += '--no-dev' }
    if ($dry) { Say "[dry-run] cd $target; uv $($syncArgs -join ' ')" }
    else {
        Push-Location $target
        try {
            & uv @syncArgs
            if ($LASTEXITCODE -ne 0) { throw "uv sync failed." }
            $version = & uv run --no-sync python -c "import openbiomech; print(openbiomech.__version__)"
            Say "mkvis3d $version is ready."
        }
        finally { Pop-Location }
    }

    # 5. Command + Start Menu shortcut
    if (-not $NoLauncher) {
        Step "Creating the mkvis3d command"
        $binDir = Join-Path $env:USERPROFILE '.local\bin'
        $cmd = Join-Path $binDir 'mkvis3d.cmd'
        $uvExe = if (Have 'uv') { (Get-Command uv).Source } else { 'uv' }
        $startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'mkvis3d.lnk'
        if ($dry) {
            Say "[dry-run] write $cmd and add $binDir to your user PATH"
            Say "[dry-run] create the Start Menu shortcut $startMenu"
        }
        else {
            New-Item -ItemType Directory -Force -Path $binDir | Out-Null
            $body = "@echo off`r`nrem Generated by install_mkvis3d_win.ps1. Runs mkvis3d from: $target`r`n`"$uvExe`" run --no-dev --project `"$target`" mkvis3d %*`r`n"
            [System.IO.File]::WriteAllText($cmd, $body, (New-Object System.Text.ASCIIEncoding))
            Say "Created $cmd"
            $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
            if (($userPath -split ';') -notcontains $binDir) {
                [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $binDir), 'User')
                Say "Added $binDir to your user PATH (open a new terminal to use `mkvis3d`)."
            }
            $conf = Join-Path $env:APPDATA 'mkvis3d'
            New-Item -ItemType Directory -Force -Path $conf | Out-Null
            Set-Content -LiteralPath (Join-Path $conf 'install.env') -Value @("MKVIS3D_DIR=$target", "MKVIS3D_LAUNCHER=$cmd") -Encoding ASCII
            try {
                $shell = New-Object -ComObject WScript.Shell
                $lnk = $shell.CreateShortcut($startMenu)
                $lnk.TargetPath = $cmd
                $lnk.Arguments = 'gui'
                $lnk.WorkingDirectory = $env:USERPROFILE
                $icon = Join-Path $target 'assets\icons\vaila.ico'
                if (Test-Path -LiteralPath $icon) { $lnk.IconLocation = $icon }
                $lnk.WindowStyle = 7
                $lnk.Description = 'mkvis3d - 3D motion capture viewer and biomechanics'
                $lnk.Save()
                Say "Created the Start Menu shortcut: $startMenu"
            }
            catch { Say "Could not create the Start Menu shortcut ($($_.Exception.Message)); the command still works." }
        }
    }

    # 6. Optional tools
    Step "Optional tools"
    if ((Have 'ffmpeg') -and (Have 'ffprobe')) { Say "ffmpeg: found (reference videos are converted for the browser when needed)." }
    else { Say "ffmpeg: not found. Optional, but needed to convert some videos and to export the A+B superposition.`n    winget install Gyan.FFmpeg" }

    Say ""
    Say "============================================================"
    Say "Done. Start mkvis3d with:"
    Say "    mkvis3d gui                      # empty viewer"
    Say "    mkvis3d gui trial.c3d            # open a file"
    Say "    mkvis3d --help                   # all commands"
    Say "Update: run this installer again.   Remove: $target\uninstall_mkvis3d_win.ps1"
    Say "============================================================"
}

try { Install-Mkvis3d }
catch { Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red }
