#!/bin/bash
#########################################################################################
# install_mkvis3d.sh — install or update mkvis3d (OpenBiomech) on Linux and macOS.     #
#                                                                                       #
# One line (pick curl OR wget; keep the /bin/bash -c "$(...)" form so questions work): #
#   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d.sh)"
#   /bin/bash -c "$(wget -qO- https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d.sh)"
# Already cloned:  ./install_mkvis3d.sh                                                 #
#                                                                                       #
# What it does (no sudo, nothing outside your home folder):                             #
#   1. checks git; installs uv (Astral) if missing                                      #
#   2. clones mkvis3d (or updates the clone) and runs `uv sync`                         #
#   3. creates the `mkvis3d` command in ~/.local/bin and a menu entry / app launcher    #
# Re-running updates. Remove with ./uninstall_mkvis3d.sh.                               #
#                                                                                       #
# Options:  --dir PATH   install folder (default ./mkvis3d; --profile = ~/mkvis3d)      #
#           --profile    install to ~/mkvis3d                                           #
#           --ref REF    branch or tag to install (default main)                        #
#           --repo URL   repository to clone                                            #
#           --dev        also install developer tools (pytest, ruff, ty, selenium)
#           --no-launcher  skip the command and menu entry                              #
#           --dry-run    print what would happen and change nothing                     #
#           -y, --yes    never ask questions                                            #
#           -h, --help                                                                  #
# Environment: MKVIS3D_DIR, MKVIS3D_REF, MKVIS3D_REPO, MKVIS3D_YES=1, MKVIS3D_BIN_DIR   #
#########################################################################################

set -euo pipefail

REPO="${MKVIS3D_REPO:-https://github.com/vaila-multimodaltoolbox/mkvis3d}"
REF="${MKVIS3D_REF:-main}"
TARGET="${MKVIS3D_DIR:-}"
BIN_DIR="${MKVIS3D_BIN_DIR:-$HOME/.local/bin}"
ASSUME_YES="${MKVIS3D_YES:-0}"
DRY_RUN=0
MAKE_LAUNCHER=1
PROFILE=0
WITH_DEV=0

usage() {
    cat <<'USAGE'
Usage: install_mkvis3d.sh [options]

Installs or updates mkvis3d (OpenBiomech) on Linux and macOS: clones the code,
runs `uv sync`, and creates the `mkvis3d` command and a menu entry / app.
No sudo; nothing is written outside your home folder and the install folder.

Options:
  --dir PATH      install folder (default ./mkvis3d)
  --profile       install to ~/mkvis3d
  --ref REF       branch or tag to install (default main)
  --repo URL      repository to clone
  --dev           also install the developer tools (pytest, ruff, ty, selenium)
  --no-launcher   skip the mkvis3d command and the menu entry
  --dry-run       print what would happen and change nothing
  -y, --yes       never ask questions
  -h, --help      this help

Environment: MKVIS3D_DIR, MKVIS3D_REF, MKVIS3D_REPO, MKVIS3D_BIN_DIR, MKVIS3D_YES=1
Remove with uninstall_mkvis3d.sh.
USAGE
}

while [ $# -gt 0 ]; do
    case "$1" in
        --dir) [ $# -ge 2 ] || { echo "--dir needs a path" >&2; exit 2; }; TARGET="$2"; shift 2 ;;
        --dir=*) TARGET="${1#*=}"; shift ;;
        --profile) PROFILE=1; shift ;;
        --ref) [ $# -ge 2 ] || { echo "--ref needs a branch or tag" >&2; exit 2; }; REF="$2"; shift 2 ;;
        --ref=*) REF="${1#*=}"; shift ;;
        --repo) [ $# -ge 2 ] || { echo "--repo needs a URL" >&2; exit 2; }; REPO="$2"; shift 2 ;;
        --repo=*) REPO="${1#*=}"; shift ;;
        --dev) WITH_DEV=1; shift ;;
        --no-launcher) MAKE_LAUNCHER=0; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -y|--yes) ASSUME_YES=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
    esac
done

OS="$(uname -s)"
case "$OS" in
    Linux) PLATFORM="linux" ;;
    Darwin) PLATFORM="mac" ;;
    *) echo "Unsupported system: $OS. On Windows use install_mkvis3d_win.ps1." >&2; exit 1 ;;
esac

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
run() { # run a command, or only show it with --dry-run
    if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi
}
have() { command -v "$1" >/dev/null 2>&1; }
interactive() { [ "$ASSUME_YES" != 1 ] && [ "$DRY_RUN" != 1 ] && [ -t 0 ] && [ -t 1 ]; }

fetch_stdout() { # print a URL to stdout with curl or wget
    if have curl; then curl -fsSL "$1"; elif have wget; then wget -qO- "$1"; else
        say "Need curl or wget to download files." >&2; return 1
    fi
}

is_mkvis3d_clone() { # $1 = dir
    [ -f "$1/pyproject.toml" ] && grep -q '^name = "mkvis3d"' "$1/pyproject.toml" 2>/dev/null
}

say "============================================================"
say "mkvis3d (OpenBiomech) — install / update  [$PLATFORM]"
say "============================================================"
[ "$DRY_RUN" = 1 ] && say "Dry run: nothing will be downloaded, written or changed."

# ── 1. Where to install ─────────────────────────────────────────────────────
step "Install location"
if [ -z "$TARGET" ]; then
    if [ "$PROFILE" = 1 ]; then
        TARGET="$HOME/mkvis3d"
    elif is_mkvis3d_clone "$PWD"; then
        TARGET="$PWD"
        say "Running inside a mkvis3d clone: updating it in place."
    elif interactive; then
        say "  [1] Portable: $PWD/mkvis3d   (default)"
        say "  [2] User profile: $HOME/mkvis3d"
        printf 'Choose [1/2]: '
        read -r choice || choice=""
        case "$choice" in 2) TARGET="$HOME/mkvis3d" ;; *) TARGET="$PWD/mkvis3d" ;; esac
    else
        TARGET="$PWD/mkvis3d"
    fi
fi
case "$TARGET" in /*) ;; *) TARGET="$PWD/$TARGET" ;; esac
say "Folder: $TARGET"
say "Source: $REPO ($REF)"

if [ -e "$TARGET" ] && ! is_mkvis3d_clone "$TARGET"; then
    if [ -d "$TARGET" ] && [ -z "$(ls -A "$TARGET" 2>/dev/null)" ]; then
        :  # an empty folder is fine
    else
        say "ERROR: $TARGET exists and is not a mkvis3d clone. Choose another folder with --dir." >&2
        exit 1
    fi
fi

# ── 2. Prerequisites ────────────────────────────────────────────────────────
step "Checking git"
if ! have git; then
    if [ "$PLATFORM" = "mac" ]; then
        say "git is missing. Install the Xcode command line tools, then run this again:"
        say "    xcode-select --install"
    else
        say "git is missing. Install it with your package manager, then run this again:"
        say "    sudo apt install git     # Debian/Ubuntu"
        say "    sudo dnf install git     # Fedora"
    fi
    [ "$DRY_RUN" = 1 ] || exit 1
else
    say "git: $(git --version)"
fi

step "Checking uv"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if have uv; then
    say "uv: $(uv --version)"
else
    say "uv (the Python package manager used by mkvis3d) is not installed."
    if interactive; then
        printf 'Install it now from astral.sh into ~/.local/bin? [Y/n]: '
        read -r answer || answer=""
        case "$answer" in [nN]*) say "uv is required. Install it from https://docs.astral.sh/uv/ and run this again."; exit 1 ;; esac
    fi
    if [ "$DRY_RUN" = 1 ]; then
        say "[dry-run] download https://astral.sh/uv/install.sh and run it"
    else
        fetch_stdout https://astral.sh/uv/install.sh | sh
        export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
        have uv || { say "uv installed but not found on PATH; open a new terminal and run this again." >&2; exit 1; }
        say "uv: $(uv --version)"
    fi
fi

# ── 3. Get the code ─────────────────────────────────────────────────────────
step "Getting mkvis3d"
if is_mkvis3d_clone "$TARGET"; then
    if [ "$DRY_RUN" = 1 ]; then
        say "[dry-run] update $TARGET to $REF (git pull --ff-only)"
    elif [ -d "$TARGET/.git" ]; then
        if [ -n "$(git -C "$TARGET" status --porcelain --untracked-files=no)" ]; then
            say "Local changes found in $TARGET: skipping the update so nothing is lost."
        else
            git -C "$TARGET" fetch --quiet origin "$REF"
            git -C "$TARGET" checkout --quiet "$REF" 2>/dev/null || git -C "$TARGET" checkout --quiet -B "$REF" FETCH_HEAD
            git -C "$TARGET" pull --ff-only --quiet origin "$REF" || say "Could not fast-forward; keeping the current version."
            say "Updated to $(git -C "$TARGET" rev-parse --short HEAD)."
        fi
    else
        say "$TARGET is not a git clone (copied sources?): leaving the code as it is."
    fi
else
    run git clone --depth 1 --branch "$REF" "$REPO" "$TARGET"
fi

# ── 4. Python environment ───────────────────────────────────────────────────
SYNC_ARGS=(--no-dev)
[ "$WITH_DEV" = 1 ] && SYNC_ARGS=()
step "Installing the Python environment (uv sync)"
if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] cd $TARGET && uv sync ${SYNC_ARGS[*]:-}"
else
    (cd "$TARGET" && uv sync ${SYNC_ARGS[@]+"${SYNC_ARGS[@]}"})
    VERSION="$(cd "$TARGET" && uv run --no-sync python -c 'import openbiomech; print(openbiomech.__version__)')"
    say "mkvis3d $VERSION is ready."
fi

# ── 5. Command + menu entry ─────────────────────────────────────────────────
UV_BIN="$(command -v uv || echo uv)"
if [ "$MAKE_LAUNCHER" = 1 ]; then
    step "Creating the mkvis3d command"
    LAUNCHER="$BIN_DIR/mkvis3d"
    if [ "$DRY_RUN" = 1 ]; then
        say "[dry-run] write $LAUNCHER (runs uv in $TARGET)"
    else
        mkdir -p "$BIN_DIR"
        cat >"$LAUNCHER" <<EOF
#!/bin/sh
# Generated by install_mkvis3d.sh. Runs mkvis3d from: $TARGET
export PATH="\$HOME/.local/bin:\$HOME/.cargo/bin:\$PATH"
exec "$UV_BIN" run --no-dev --project "$TARGET" mkvis3d "\$@"
EOF
        chmod +x "$LAUNCHER"
        say "Created $LAUNCHER"
        mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/mkvis3d"
        {
            printf 'MKVIS3D_DIR=%s\n' "$TARGET"
            printf 'MKVIS3D_LAUNCHER=%s\n' "$LAUNCHER"
        } >"${XDG_CONFIG_HOME:-$HOME/.config}/mkvis3d/install.env"
    fi

    if [ "$PLATFORM" = "linux" ]; then
        APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
        if [ "$DRY_RUN" = 1 ]; then
            say "[dry-run] write $APPS/mkvis3d.desktop"
        else
            mkdir -p "$APPS"
            cat >"$APPS/mkvis3d.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=mkvis3d
Comment=3D motion capture viewer and biomechanics (OpenBiomech)
Exec=$LAUNCHER gui
Icon=$TARGET/assets/icons/vaila.png
Terminal=false
Categories=Science;Education;
EOF
            say "Created menu entry $APPS/mkvis3d.desktop"
        fi
    else
        APP="$HOME/Applications/mkvis3d.app"
        if [ "$DRY_RUN" = 1 ]; then
            say "[dry-run] create $APP"
        else
            mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
            cat >"$APP/Contents/MacOS/mkvis3d" <<EOF
#!/bin/sh
exec "$LAUNCHER" gui
EOF
            chmod +x "$APP/Contents/MacOS/mkvis3d"
            [ -f "$TARGET/assets/icons/vaila.icns" ] && cp "$TARGET/assets/icons/vaila.icns" "$APP/Contents/Resources/mkvis3d.icns"
            cat >"$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>mkvis3d</string>
<key>CFBundleDisplayName</key><string>mkvis3d</string>
<key>CFBundleIdentifier</key><string>org.vaila.mkvis3d.launcher</string>
<key>CFBundleExecutable</key><string>mkvis3d</string>
<key>CFBundleIconFile</key><string>mkvis3d</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><false/>
</dict></plist>
EOF
            say "Created $APP (open it from Launchpad or Finder)"
        fi
    fi
    case ":$PATH:" in
        *":$BIN_DIR:"*) ;;
        *)
            say ""
            say "NOTE: $BIN_DIR is not on your PATH yet. Add this line to ~/.zshrc or ~/.bashrc:"
            say "    export PATH=\"$BIN_DIR:\$PATH\""
            ;;
    esac
fi

# ── 6. Optional tools ───────────────────────────────────────────────────────
step "Optional tools"
if have ffmpeg && have ffprobe; then
    say "ffmpeg: found (reference videos are converted for the browser when needed)."
else
    say "ffmpeg: not found. Optional, but needed to convert some videos and to export the A+B superposition."
    if [ "$PLATFORM" = "mac" ]; then say "    brew install ffmpeg"; else say "    sudo apt install ffmpeg"; fi
fi
if have google-chrome || have chromium || have chromium-browser || have firefox || [ -d "/Applications/Google Chrome.app" ] || [ -d "/Applications/Firefox.app" ] || [ "$PLATFORM" = "mac" ]; then
    :
else
    say "browser: no Chrome, Chromium or Firefox found; mkvis3d opens in your default browser."
fi

say ""
say "============================================================"
say "Done. Start mkvis3d with:"
say "    mkvis3d gui                      # empty viewer"
say "    mkvis3d gui trial.c3d            # open a file"
say "    mkvis3d --help                   # all commands"
say "Update: run this installer again.   Remove: $TARGET/uninstall_mkvis3d.sh"
say "============================================================"
