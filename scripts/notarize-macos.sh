#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/apple-retry.sh
profile="${1:?Usage: bash scripts/notarize-macos.sh KEYCHAIN_PROFILE [SUBMISSION_ID]}"
submission="${2:-}"
notary() {
  if [ -n "${NOTARY_KEYCHAIN:-}" ]; then
    xcrun notarytool "$@" --keychain "$NOTARY_KEYCHAIN"
  else
    xcrun notarytool "$@"
  fi
}
artifact_root="${DIST_ROOT:-dist}"
mkdir -p build
if [ -z "$submission" ]; then
  notary submit build/macos-notary-submission.zip --keychain-profile "$profile" --output-format json > build/notary-submission.json
  submission="$(python3 -c 'import json; print(json.load(open("build/notary-submission.json"))["id"])')"
fi
printf 'Notarization submission: %s\n' "$submission"
notary wait "$submission" --keychain-profile "$profile" --timeout 10m --output-format json > build/notary-result.json
python3 -c 'import json; r=json.load(open("build/notary-result.json")); print(r); assert r.get("status")=="Accepted", "Apple has not accepted this submission"'
notary log "$submission" --keychain-profile "$profile" build/notary-log.json
package_dir="build/macos-signed-payload"
for bundle in 'Share Stream.vst3' 'Share Stream.component' 'Share Stream Chat.app'; do
  if ! xcrun stapler validate "$package_dir/$bundle" > /dev/null 2>&1; then
    retry_apple xcrun stapler staple "$package_dir/$bundle"
  fi
  retry_apple xcrun stapler validate "$package_dir/$bundle"
  codesign --verify --deep --strict "$package_dir/$bundle"
done
retry_apple spctl --assess --type execute --verbose=2 "$package_dir/Share Stream Chat.app"
python3 - <<'PY'
import json, os
from pathlib import Path
result=json.loads(Path('build/notary-result.json').read_text())
log=json.loads(Path('build/notary-log.json').read_text())
report={
    'submissionId':result['id'], 'status':result['status'],
    'uploadDate':log.get('uploadDate'), 'issues':log.get('issues'),
    'stapledBundles':['Share Stream.vst3','Share Stream.component','Share Stream Chat.app'],
    'gatekeeper':'Notarized Developer ID',
}
(Path(os.environ.get('DIST_ROOT', 'dist')) / 'NOTARIZATION.json').write_text(json.dumps(report,indent=2)+'\n')
PY
