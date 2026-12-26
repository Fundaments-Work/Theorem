#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'

# Resolve this script's directory. Works when run from the repo, or when piped
# via `curl | bash` (in which case BASH_SOURCE[0] is empty and there is no
# local repo to resolve against).
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" ]]; then
    SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
fi

repo_root=""
if [[ -n "$SCRIPT_DIR" ]]; then
    repo_root="$(cd -- "$SCRIPT_DIR/.." && pwd 2>/dev/null || true)"
fi

# ── Cleanup trap ──
TMPFILES=()
cleanup() {
    for f in "${TMPFILES[@]}"; do rm -rf -- "$f" 2>/dev/null || true; done
}
trap cleanup EXIT

output_dir=""
if [[ -n "$repo_root" && -d "$repo_root" ]]; then
    output_dir="$repo_root/dist/packages/linux"
else
    output_dir="$(mktemp -d "${TMPDIR:-/tmp}/theorem-install.XXXXXX")"
    TMPFILES+=("$output_dir")
fi

# ── Logging ──
log_info()  { echo "[$(date +'%H:%M:%S')] INFO: $*" >&2; }
log_warn()  { echo "[$(date +'%H:%M:%S')] WARN: $*" >&2; }
log_error() { echo "[$(date +'%H:%M:%S')] ERROR: $*" >&2; }

# ── Detect architecture ──
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64)  ARCH="amd64"  ;;
    aarch64)
        log_error "No Linux build for ARM (aarch64) is published yet; only x86_64."
        log_error "Build from source: https://github.com/fundaments-work/Theorem#quick-start-development"
        exit 1 ;;
    *)       log_error "Unsupported architecture: $ARCH"; exit 1 ;;
esac

GH_REPO="fundaments-work/Theorem"

# ── Paths ──
APP_DIR="$HOME/.local/lib/theorem"
BIN_DIR="$HOME/.local/bin"

# ── Kill running instances ──
kill_theorem() {
    local pids pid
    pids="$(pgrep -x theorem 2>/dev/null || true)"
    if [[ -n "$pids" ]]; then
        log_info "Stopping running Theorem process(es): $(echo "$pids" | tr '\n' ' ')"
        while IFS= read -r pid; do
            [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null || true
        done <<< "$pids"
        sleep 1
        # Force kill if still running
        pids="$(pgrep -x theorem 2>/dev/null || true)"
        if [[ -n "$pids" ]]; then
            while IFS= read -r pid; do
                [[ -n "$pid" ]] && kill -KILL "$pid" 2>/dev/null || true
            done <<< "$pids"
        fi
        log_info "Stopped"
    fi
}

# ── Download & Verify ──
download_release() {
    local -r bundle_type="$1"
    local pattern=""

    case "$bundle_type" in
        deb)      pattern="Theorem_${VERSION}_${ARCH}.deb" ;;
        rpm)      pattern="Theorem-${VERSION}-1.${ARCH}.rpm" ;;
        appimage) pattern="Theorem_${VERSION}_${ARCH}.AppImage" ;;
    esac

    local -r base_url="https://github.com/$GH_REPO/releases/download/v${VERSION}"
    local -r url="$base_url/$pattern"
    local -r dest="$output_dir/$pattern"
    local -r sums_file="$output_dir/SHA256SUMS"

    mkdir -p "$output_dir"
    log_info "Downloading $pattern ..."
    curl -fsSL "$url" -o "$dest"
    log_info "Downloaded $pattern"

    if [[ "${ALLOW_UNVERIFIED:-false}" == "true" ]]; then
        log_warn "Skipping SHA-256 verification (--allow-unverified)"
    else
        need_cmd sha256sum
        log_info "Downloading SHA256SUMS for v${VERSION} ..."
        if ! curl -fsSL "$base_url/SHA256SUMS" -o "$sums_file"; then
            log_error "Release v${VERSION} did not provide SHA256SUMS; refusing unverified installation."
            log_error "Re-run with --allow-unverified only if you have independently verified the artifact."
            exit 1
        fi
        local expected_line=""
        expected_line="$(grep -E "^[0-9a-fA-F]{64}[[:space:]]+${pattern//./\\.}$" "$sums_file" || true)"
        if [[ -z "$expected_line" ]]; then
            log_error "No SHA-256 entry found for $pattern in SHA256SUMS"
            exit 1
        fi
        local -r check_file="$output_dir/.${pattern}.sha256"
        printf '%s\n' "$expected_line" > "$check_file"
        (cd "$output_dir" && sha256sum -c "$check_file" --status) || {
            log_error "SHA-256 checksum verification FAILED for $pattern!"
            rm -f "$dest" "$check_file"
            exit 1
        }
        rm -f "$check_file"
        log_info "SHA-256 checksum verified for $pattern"
    fi

    ARTIFACT="$dest"
}

# ── Distro detection ──
detect_bundle() {
    # deb-based (Debian, Ubuntu, Pop, Mint)
    if command -v apt >/dev/null 2>&1 || command -v dpkg >/dev/null 2>&1; then
        printf "deb\n"
    else
        # AppImage runs on any distribution. Note: no .rpm is currently
        # published, so rpm-based distros fall back to the AppImage.
        printf "appimage\n"
    fi
}

need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        log_error "Missing required command: $1"
        exit 1
    fi
}

run_as_root() {
    if [[ "${EUID}" -eq 0 ]]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "$@"
    else
        log_error "Need root privileges: $*"
        exit 1
    fi
}

# ── Local deb install (without root) ──
install_deb_locally() {
    local -r artifact="$1"
    local -r icons_root="$HOME/.local/share/icons/hicolor"
    need_cmd bsdtar
    local temp_dir
    temp_dir="$(mktemp -d)"
    TMPFILES+=("$temp_dir")

    mkdir -p "$APP_DIR" "$BIN_DIR" "$HOME/.local/share/applications" "$icons_root"
    rm -rf "$APP_DIR/usr"
    rm -f "$BIN_DIR/theorem-daemon"

    bsdtar -xf "$artifact" -C "$temp_dir"
    bsdtar -xzf "$temp_dir/data.tar.gz" -C "$APP_DIR"

    ln -sf "$APP_DIR/usr/bin/theorem" "$BIN_DIR/theorem"
    cp -f "$APP_DIR/usr/share/applications/Theorem.desktop" "$HOME/.local/share/applications/theorem.desktop"
    sed -i "s|^Exec=theorem|Exec=$BIN_DIR/theorem|" "$HOME/.local/share/applications/theorem.desktop"

    while IFS= read -r icon; do
        local relative_path="${icon#"$APP_DIR/usr/share/icons/hicolor/"}"
        install -Dm644 "$icon" "$icons_root/$relative_path"
    done < <(find "$APP_DIR/usr/share/icons/hicolor" -type f -name "theorem.png" 2>/dev/null || true)

    update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
    gtk-update-icon-cache -q "$icons_root" 2>/dev/null || true

    log_info "Installed Theorem into $APP_DIR"
}

# ── AppImage install ──
install_appimage() {
    local -r artifact="$1"
    local -r icons_root="$HOME/.local/share/icons/hicolor"
    mkdir -p "$APP_DIR" "$BIN_DIR" "$HOME/.local/share/applications"
    rm -rf "$APP_DIR/usr"
    rm -f "$BIN_DIR/theorem-daemon"

    install -Dm755 "$artifact" "$APP_DIR/Theorem.AppImage"
    ln -sf "$APP_DIR/Theorem.AppImage" "$BIN_DIR/theorem"

    # The icon of the version being installed: from this checkout when run
    # from the repo, else from that release's tag.
    local size file
    for size in 32x32:32x32.png 128x128:128x128.png 256x256:128x128@2x.png 512x512:icon.png; do
        file="${size#*:}"
        size="${size%%:*}"
        if [[ -n "$repo_root" && -f "$repo_root/src-tauri/icons/$file" ]]; then
            install -Dm644 "$repo_root/src-tauri/icons/$file" "$icons_root/$size/apps/theorem.png"
        else
            mkdir -p "$icons_root/$size/apps"
            curl -fsSL -o "$icons_root/$size/apps/theorem.png" \
                "https://raw.githubusercontent.com/$GH_REPO/v$VERSION/src-tauri/icons/$file" \
                || log_warn "Could not download the $size icon"
        fi
    done

    cat > "$HOME/.local/share/applications/theorem.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Theorem
Comment=Local-first reader for PDFs, EPUBs, and RSS with markdown export.
Exec=$BIN_DIR/theorem %F
Icon=theorem
Terminal=false
Categories=Education;
MimeType=application/epub+zip;application/x-mobipocket-ebook;application/vnd.amazon.ebook;application/vnd.amazon.mobi8-ebook;application/x-fictionbook+xml;application/vnd.comicbook+zip;application/vnd.comicbook-rar;application/pdf;
StartupWMClass=theorem
DESKTOP

    update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
    gtk-update-icon-cache -q "$HOME/.local/share/icons/hicolor" 2>/dev/null || true

    log_info "Installed AppImage to $APP_DIR/Theorem.AppImage"
}

# ── Usage ──
usage() {
    cat <<EOF
Usage: ./scripts/install-linux.sh [--version VERSION] [--beta] [--bundle deb|rpm|appimage]

Downloads Theorem from GitHub and installs it.
If --version is omitted, auto-detects the latest stable release (or latest beta with --beta).

Options:
    --version VERSION   Install a specific version (default: latest stable)
    --beta, --prerelease Install the latest beta / pre-release version
    --bundle TYPE       Package format: deb, appimage (default: auto-detect)
    --allow-unverified  Skip SHA256SUMS verification (unsafe)
    --print-latest      Print the latest available version and exit
    -h, --help          Show this help

Note: only .deb and .AppImage are published, for x86_64. rpm-based
distros (Fedora, RHEL, SUSE) install the AppImage.
EOF
    exit "${1:-0}"
}

# ── Main ──
VERSION="${VERSION:-}"
bundle="${BUNDLE:-auto}"
BETA="${BETA:-false}"
ALLOW_UNVERIFIED="${ALLOW_UNVERIFIED:-false}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)  VERSION="$2"; shift 2 ;;
        --beta|--prerelease) BETA=true; shift ;;
        --bundle|-b) bundle="$2"; shift 2 ;;
        --allow-unverified) ALLOW_UNVERIFIED=true; shift ;;
    --print-latest)
        need_cmd jq
        if [[ "$BETA" == "true" ]]; then
            curl -fsSL "https://api.github.com/repos/$GH_REPO/releases" | jq -r '([.[] | select(.prerelease == true)][0].tag_name // .[0].tag_name) | ltrimstr("v")'
        else
            curl -fsSL "https://api.github.com/repos/$GH_REPO/releases/latest" | jq -r '.tag_name | ltrimstr("v")'
        fi
        exit 0
        ;;
    --help|-h)  usage 0 ;;
    *)          log_error "Unknown argument: $1"; usage 1 ;;
    esac
done

need_cmd curl

# Auto-detect latest version
if [[ -z "$VERSION" ]]; then
    need_cmd jq
    if [[ "$BETA" == "true" ]]; then
        VERSION="$(curl -fsSL "https://api.github.com/repos/$GH_REPO/releases" | jq -r '([.[] | select(.prerelease == true)][0].tag_name // .[0].tag_name) | ltrimstr("v")')"
        if [[ -z "$VERSION" || "$VERSION" == "null" ]]; then
            log_error "Failed to detect latest beta version from GitHub"
            exit 1
        fi
        log_info "Latest beta release: v$VERSION"
    else
        VERSION="$(curl -fsSL "https://api.github.com/repos/$GH_REPO/releases/latest" | jq -r '.tag_name | ltrimstr("v")')"
        if [[ -z "$VERSION" || "$VERSION" == "null" ]]; then
            log_error "Failed to detect latest version from GitHub"
            exit 1
        fi
        log_info "Latest release: v$VERSION"
    fi
fi

if [[ "$bundle" == "auto" ]]; then
    bundle="$(detect_bundle)"
fi

log_info "Installing Theorem v$VERSION ($bundle) for $ARCH"

# Kill running instances before replacing files
kill_theorem

# Download
download_release "$bundle"

# Install
case "$bundle" in
    deb)
        if command -v apt >/dev/null 2>&1; then
            run_as_root apt install -y --reinstall "$ARTIFACT"
        elif command -v dpkg >/dev/null 2>&1; then
            run_as_root dpkg -i "$ARTIFACT"
        else
            install_deb_locally "$ARTIFACT"
        fi
        ;;
    rpm)
        if command -v dnf >/dev/null 2>&1; then
            run_as_root dnf install -y "$ARTIFACT"
        elif command -v yum >/dev/null 2>&1; then
            run_as_root yum localinstall -y "$ARTIFACT"
        elif command -v zypper >/dev/null 2>&1; then
            run_as_root zypper --non-interactive install "$ARTIFACT"
        elif command -v rpm >/dev/null 2>&1; then
            run_as_root rpm -Uvh --replacepkgs "$ARTIFACT"
        else
            install_deb_locally "$ARTIFACT"
        fi
        ;;
    appimage)
        install_appimage "$ARTIFACT"
        ;;
esac

log_info "Theorem v$VERSION installed successfully"
log_info "App: $BIN_DIR/theorem"

if command -v pacman >/dev/null 2>&1; then
    log_info "Arch Linux detected — for a native package, use docs/PKGBUILD:"
    log_info "  cd theorem && makepkg -si"
fi

# Clean up the temp download directory if we ran standalone (no repo checkout).
cleanup
exit 0
