#!/bin/sh
# Runs the native end-to-end scheme in a brand-new simulator against the stack
# `Backend/e2e/run.ts` started. Call it through `bun run test:ios-e2e`.
#   sh Scripts/e2e/run-ios.sh <artifacts folder>
# Reads E2E_API_URL and E2E_SYNC_URL, and passes TEST_RUNNER_E2E_* through to
# the UI tests. The simulator is deleted afterwards, even on failure.
set -eu
artifacts=${1:?usage: run-ios.sh <artifacts folder>}
: "${E2E_API_URL:?E2E_API_URL is required}" "${E2E_SYNC_URL:?E2E_SYNC_URL is required}"
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$repo"
app=$(sed -n 's/^name: *//p' project.yml | head -1)
scheme="${app}E2E"

# A build needs the xcconfig; the example disables PostHog and push gateways.
[ -f Config/Secrets.xcconfig ] || cp Config/Secrets.xcconfig.example Config/Secrets.xcconfig
xcodegen generate --quiet

# The newest iOS runtime and the newest standard iPhone it supports.
set -- $(xcrun simctl list -j runtimes available | bun -e '
  const { runtimes } = JSON.parse(await Bun.stdin.text())
  const ios = runtimes.filter((r) => r.platform === "iOS" && r.isAvailable).at(-1)
  const model = (d) => Number(d.name.match(/^iPhone (\d+)$/)?.[1] ?? 0)
  const phone = ios?.supportedDeviceTypes.filter(model).sort((a, b) => model(a) - model(b)).at(-1)
  if (ios && phone) console.log(ios.identifier, phone.identifier)')
[ "$#" -eq 2 ] || { echo "No iOS simulator runtime with an iPhone is installed" >&2; exit 1; }
device=$(xcrun simctl create "$scheme $$" "$2" "$1")
logger=
trap '[ -z "$logger" ] || kill "$logger" 2>/dev/null; xcrun simctl shutdown "$device" >/dev/null 2>&1 || true; xcrun simctl delete "$device" >/dev/null 2>&1 || true' EXIT INT TERM
xcrun simctl boot "$device"
# The app's own log (its subsystem, networking and errors) explains failures
# that a final screenshot cannot.
xcrun simctl spawn "$device" log stream --level info --style compact \
  --predicate "process == \"$app\" AND NOT subsystem BEGINSWITH \"com.apple.dt.xctest\" AND NOT subsystem BEGINSWITH \"com.apple.Accessibility\" AND NOT subsystem BEGINSWITH \"com.apple.UIKit\"" \
  > "$artifacts/simulator.log" 2>&1 &
logger=$!

# Ad-hoc signed ("Sign to Run Locally"), never unsigned: an unsigned app has no
# Keychain entitlement, so saving the session fails just as it would for users.
rm -rf "$artifacts/$scheme.xcresult"
set -o pipefail 2>/dev/null || true
xcodebuild test \
  -project "$app.xcodeproj" \
  -scheme "$scheme" \
  -destination "platform=iOS Simulator,id=$device" \
  -derivedDataPath build/E2EDerivedData \
  -resultBundlePath "$artifacts/$scheme.xcresult" \
  CODE_SIGN_IDENTITY=- \
  API_URL="$E2E_API_URL" \
  POWERSYNC_URL="$E2E_SYNC_URL" \
  POSTHOG_PROJECT_TOKEN= \
  PUSH_GATEWAY_URL= \
  > "$artifacts/xcodebuild.log" 2>&1 || {
    status=$?
    grep -E "error:|failed|Test Case .* failed|\*\* TEST" "$artifacts/xcodebuild.log" | tail -40 >&2
    exit "$status"
  }
grep -E "Test Suite .* (passed|failed)|Executed [0-9]+ test" "$artifacts/xcodebuild.log" | tail -5
