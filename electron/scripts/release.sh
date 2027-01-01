#!/bin/zsh
# Publishes the Electron app as a GitHub Release anyone can download, and that installed copies
# update themselves to. Run from the public repository, after the checks on a real screen.
#
#   electron/scripts/release.sh            # builds and publishes the version in electron/package.json
#   DRY_RUN=1 electron/scripts/release.sh  # builds and shows what would be published
#
# Needs the tag v<version> pushed, every change committed, and the "Overlay Local Signing"
# certificate. Installed copies only accept updates signed with that same certificate, so keep a
# backup of it: without it, everyone would have to download Overlay again by hand.
set -euo pipefail

electron_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_dir="$(cd "$electron_dir/.." && pwd)"
product="Overlay Electron"
version="$(node -p 'require(process.argv[1]).version' "$electron_dir/package.json")"
tag="v$version"
repo="Pprathmesh24/Overlay"
zip_name="Overlay-Electron-$version-mac-arm64.zip"
cd "$repo_dir"

fail() { echo "$1" >&2; exit 1; }
[[ "$(uname -m)" == arm64 ]] || fail "Releases are built on an Apple silicon Mac."
if [[ "${DRY_RUN:-0}" != 1 ]]; then
  git rev-parse -q --verify "refs/tags/$tag" >/dev/null || fail "No tag $tag. Tag the commit that was checked first."
  [[ "$(git rev-parse "$tag^{commit}")" == "$(git rev-parse HEAD)" ]] || fail "$tag isn't the current commit."
  [[ -n "$(git ls-remote --tags origin "$tag")" ]] || fail "$tag isn't on GitHub yet: git push origin $tag"
  ! gh release view "$tag" --repo "$repo" >/dev/null 2>&1 || fail "$tag is already released. Never replace a version people have."
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
RELEASE=1 INSTALL_DIR="$work/app" "$electron_dir/scripts/build-app.sh"
ditto -c -k --keepParent "$work/app/$product.app" "$work/$zip_name"

awk -v v="$version" '
  $0 ~ "^## Overlay Electron " v " " { found = 1; next }
  found && /^## / { exit }
  found { print }
' CHANGELOG.md > "$work/changes.md"
[[ -s "$work/changes.md" ]] || fail "No CHANGELOG entry for $version."
cat "$work/changes.md" - > "$work/notes.md" <<NOTES

### Install (Apple silicon, macOS 26 or later)
1. Download \`$zip_name\`, open it, and move **Overlay Electron** to your Applications folder.
2. Open it. macOS says it can't check the app, because it isn't registered with Apple.
3. Go to **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**. This is needed once.

After that Overlay updates itself. SHA-256: \`$(shasum -a 256 "$work/$zip_name" | cut -d' ' -f1)\`
NOTES

node -e '
  const [version, url, out] = process.argv.slice(1);
  const updateTo = { version, name: version, notes: "", pub_date: new Date().toISOString(), url };
  require("node:fs").writeFileSync(out, JSON.stringify({ currentRelease: version, releases: [{ version, updateTo }] }, null, 2) + "\n");
' "$version" "https://github.com/$repo/releases/download/$tag/$zip_name" "$work/releases.json"

if [[ "${DRY_RUN:-0}" == 1 ]]; then
  cat "$work/notes.md" "$work/releases.json"
  ls -lh "$work/$zip_name"
  echo "Nothing was published."
  exit 0
fi
gh release create "$tag" "$work/$zip_name" "$work/releases.json" --repo "$repo" --title "Overlay Electron $version" \
  --notes-file "$work/notes.md" --latest --verify-tag
echo "Released Overlay Electron $version: https://github.com/$repo/releases/tag/$tag"
