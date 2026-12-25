#!/bin/sh
# Xcode Cloud starts from a clean checkout: prepare the current web bundle
# and CocoaPods before Xcode resolves or archives the native workspace.
set -eu
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALL_CLEANUP=1
export COCOAPODS_DISABLE_STATS=true

RELEASE_ROOT="${CI_PRIMARY_REPOSITORY_PATH:-$(cd "$(dirname "$0")/../../.." && pwd)}"
test -n "$RELEASE_ROOT"
test -f "$RELEASE_ROOT/package-lock.json"
cd "$RELEASE_ROOT"

# Keep the archive independent of the runner's Homebrew simdjson ABI.
# These digests are from https://nodejs.org/dist/v22.24.0/SHASUMS256.txt.
NODE_RELEASE=v22.24.0
case "$(uname -m)" in
  arm64) NODE_ARCH=arm64; NODE_SHA=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b ;;
  x86_64) NODE_ARCH=x64; NODE_SHA=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741 ;;
  *) echo "Unsupported Mac architecture" >&2; exit 1 ;;
esac
NODE_DIST="node-$NODE_RELEASE-darwin-$NODE_ARCH"
NODE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/padel-node.XXXXXXXX")"
(
  cd "$NODE_ROOT"
  curl --fail --silent --show-error --location --retry 3 --max-time 180 \
    "https://nodejs.org/dist/$NODE_RELEASE/$NODE_DIST.tar.gz" -o "$NODE_DIST.tar.gz"
  printf '%s  %s\n' "$NODE_SHA" "$NODE_DIST.tar.gz" | shasum -a 256 -c -
  tar -xzf "$NODE_DIST.tar.gz"
)
export PATH="$NODE_ROOT/$NODE_DIST/bin:$PATH"
test "$(node --version)" = "$NODE_RELEASE"
if ! command -v pod >/dev/null 2>&1; then
  brew install cocoapods
fi

npm ci
node scripts/check-ios-build-env.mjs
node scripts/check-ios-scene.mjs
npm run build
npm exec -- cap sync ios
test -f ios/App/Pods/Target\ Support\ Files/Pods-App/Pods-App.release.xcconfig
echo "Current app assets and native dependencies are ready for archive."
