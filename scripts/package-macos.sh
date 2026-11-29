#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SIGNING_IDENTITY:?Set SIGNING_IDENTITY to your Developer ID Application certificate identity or SHA-1}"
artifact_root="${DIST_ROOT:-dist}"
package_dir="build/macos-signed-payload"
rm -rf "$package_dir"
mkdir -p "$artifact_root" "$package_dir"
rm -f "$artifact_root/NOTARIZATION.json"
for format in VST3 AU Chat; do
  case "$format" in
    VST3) bundle="Share Stream.vst3";;
    AU) bundle="Share Stream.component";;
    Chat) bundle="Share Stream Chat.app";;
  esac
  if [ "$format" = Chat ]; then
    source_bundle="build/ShareStreamChat/$bundle"
  else
    source_bundle="build/ShareStream_artefacts/Release/$format/$bundle"
  fi
  ditto "$source_bundle" "$package_dir/$bundle"
  if [ "$format" = Chat ]; then
    node desktop/scripts/sign.cjs "$package_dir/$bundle"
  else
    codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" "$package_dir/$bundle"
  fi
  codesign --verify --deep --strict -R '=anchor apple generic and certificate leaf[subject.OU] = "3WKK5AGY66"' "$package_dir/$bundle"
  signature_info="$(codesign -dv --verbose=4 "$package_dir/$bundle" 2>&1)"
  if [[ "$signature_info" != *"Authority=Developer ID Application:"* ]]; then
    printf 'Expected a Developer ID Application signature for %s\n' "$bundle" >&2
    exit 1
  fi
done
ditto -c -k --sequesterRsrc "$package_dir" build/macos-notary-submission.zip
