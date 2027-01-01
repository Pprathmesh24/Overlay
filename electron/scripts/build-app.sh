#!/bin/zsh
# Builds the app, signs it and installs it as ~/Applications/Overlay Electron.app. The version
# comes from electron/package.json.
#
#   electron/scripts/build-app.sh
#   INSTALL_DIR=/some/dir electron/scripts/build-app.sh   # install somewhere else
#   SKIP_HELPER=1 electron/scripts/build-app.sh       # package without the native helper
#   RELEASE=1 electron/scripts/build-app.sh           # for publishing (release.sh): updates itself
#   HELPER_BINARY=/path/OverlayHelper electron/scripts/build-app.sh   # use a helper already built
#
# Signing: with the "Overlay Local Signing" certificate when this Mac has it, otherwise without
# one ("ad hoc"), which works the same but makes macOS ask for the permissions again after each
# rebuild. Choices for a self-signed certificate, no notarization:
# - No hardened runtime. It's only required for notarization, which needs a paid Developer ID.
#   With a self-signed certificate it would also break the app: hardened runtime turns on
#   library validation, which only accepts libraries signed by the same Team ID, and a
#   self-signed certificate has none, so Electron couldn't load its own framework without the
#   disable-library-validation exception. Without hardened runtime, microphone access needs only
#   the usage description in Info.plist (no audio-input entitlement).
# - No timestamp: Apple's timestamp server only stamps Apple-issued certificates.
# - The certificate keeps the same identity across rebuilds, so the permissions macOS grants
#   (Accessibility, Screen Recording, Microphone, Speech Recognition) survive a rebuild. The
#   helper runs inside this app, so macOS asks for and records them under "Overlay Electron".
set -euo pipefail

electron_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_dir="$(cd "$electron_dir/.." && pwd)"
product="Overlay Electron"
version="$(node -p 'require(process.argv[1]).version' "$electron_dir/package.json")"
install_dir="${INSTALL_DIR:-$HOME/Applications}"
identity="${SIGN_IDENTITY:-Overlay Local Signing}"
installed="$install_dir/$product.app"

free_kb="$(df -k "$HOME" | awk 'NR==2 {print $4}')"
if (( free_kb < 1048576 )); then
  echo "Less than 1 GB free on the disk; a build needs about 600 MB. Free some space first." >&2
  exit 1
fi

# The certificate is self-signed, so `security find-identity -v` (valid only) doesn't list it.
if ! security find-identity -p codesigning | grep -q "\"$identity\""; then
  if [[ -n "${SIGN_IDENTITY:-}" || "${RELEASE:-0}" == 1 ]]; then
    echo "Signing identity \"$identity\" not found (security find-identity -p codesigning)." >&2
    exit 1
  fi
  echo "No \"$identity\" certificate: signing without one. macOS will ask for the permissions again after a rebuild." >&2
  identity="-"
fi

# MARK: The native helper
helper=""
if [[ -n "${HELPER_BINARY:-}" ]]; then
  helper="$HELPER_BINARY"
  if [[ ! -x "$helper" || "$(basename "$helper")" != OverlayHelper ]]; then
    echo "HELPER_BINARY must be an executable named OverlayHelper: $helper" >&2
    exit 1
  fi
  echo "Using the helper at $helper (not rebuilt)." >&2
elif [[ "${SKIP_HELPER:-0}" == 1 ]]; then
  echo "SKIP_HELPER=1: packaging without the helper." >&2
elif grep -q '"OverlayHelper"' "$repo_dir/Package.swift"; then
  echo "Building the helper: swift build -c release --product OverlayHelper" >&2
  (cd "$repo_dir" && swift build -c release --product OverlayHelper >&2)
  helper="$(cd "$repo_dir" && swift build -c release --show-bin-path)/OverlayHelper"
  if [[ ! -x "$helper" ]]; then
    echo "The helper built, but $helper is missing." >&2
    exit 1
  fi
else
  echo "No OverlayHelper target in Package.swift yet: packaging WITHOUT the helper." >&2
  echo "The app will start and say the helper is missing." >&2
fi

# MARK: Liquid Glass add-on (the panel's glass; without it the panel draws its own)
glass="$("$electron_dir/scripts/build-glass.sh")"

# MARK: The app
cd "$electron_dir"
[[ -d node_modules ]] || npm ci
npm run --silent build

# A copy downloaded as a zip has no git history.
commit="$(git -C "$repo_dir" rev-parse --short HEAD 2>/dev/null || echo download)"
build="$(git -C "$repo_dir" rev-list --count HEAD 2>/dev/null || echo 1)"
if [[ -n "$(git -C "$repo_dir" status --porcelain -- electron native 2>/dev/null)" ]]; then
  commit="$commit-modified"
fi
# A release updates itself. OVERLAY_REPORTS_DSN is where error reports go; without it they're off.
updates=false
if [[ "${RELEASE:-0}" == 1 ]]; then
  if [[ "$commit" == *-modified || "$commit" == download ]]; then
    echo "RELEASE=1 needs every change committed, so the release can be traced to its code." >&2
    exit 1
  fi
  updates=true
fi
apple_signed=false
if [[ "$identity" == "Developer ID Application"* ]]; then apple_signed=true; fi
printf '{ %s"updates": %s, "version": "%s", "commit": "%s", "appleSigned": %s, "reportsDsn": "%s" }\n' \
  "${development_field:-}" "$updates" "$version" "$commit" "$apple_signed" "${OVERLAY_REPORTS_DSN:-}" > dist/build-info.json

plist="$repo_dir/Resources/Info.plist"
mic_text="$(/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$plist")"
speech_text="$(/usr/libexec/PlistBuddy -c 'Print :NSSpeechRecognitionUsageDescription' "$plist")"

# Assembled and signed in a local temporary folder (synced folders add
# Finder metadata that codesign rejects).
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
echo "Packaging and signing with \"$identity\"…" >&2
app="$(OVERLAY_STAGE="$stage" OVERLAY_HELPER_BINARY="$helper" OVERLAY_GLASS_ADDON="$glass" OVERLAY_IDENTITY="$identity" \
  OVERLAY_MIC_TEXT="$mic_text" OVERLAY_SPEECH_TEXT="$speech_text" OVERLAY_BUILD="$build" \
  OVERLAY_COMMIT="$commit" node scripts/package.mjs | tail -1)/$product.app"

codesign --verify --strict --deep "$app"
codesign --verify --strict "$app/Contents/Resources/glass.node"
if [[ -n "$helper" ]]; then
  codesign --verify --strict "$app/Contents/Resources/OverlayHelper"
fi

mkdir -p "$install_dir"
rm -rf "$installed"
ditto "$app" "$installed"
codesign --verify --strict --deep "$installed"

echo "Installed $product $version (build $build, $commit) at $installed" >&2
codesign -dvv "$installed" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|CodeDirectory)' >&2 || true
if [[ -n "$helper" ]]; then
  echo "Helper included: $(codesign -dvv "$installed/Contents/Resources/OverlayHelper" 2>&1 | grep -E '^(Authority|Signature)' | head -1)" >&2
else
  echo "Helper NOT included." >&2
fi
echo "Open it: pkill -x \"$product\"; open \"$installed\"" >&2
