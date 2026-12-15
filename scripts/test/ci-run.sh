#!/usr/bin/env bash
set -euo pipefail
export RELAY_TEST_NATIVE=1
project=$1 runner=$2 slice=$3
shift 3
runner_temp="${RUNNER_TEMP//\\//}"
listing="$runner_temp/$project-$runner-files.json"
paths="$runner_temp/$project-$runner-paths"
npx vitest list --project "$project" --filesOnly --json="$listing"
selection=("$project" "$runner" "$listing" "$slice")
if [[ "$project" == architecture && "$runner" == ubuntu && -n "${SOURCE_GUARDS:-}" ]]; then
  read -ra checked <<< "$SOURCE_GUARDS"
  selection+=("${checked[@]}")
fi
npx tsx scripts/test/ci-files.ts select "${selection[@]}" > "$paths"
files=()
while IFS= read -r -d '' file; do files+=("$file"); done < "$paths"
if [ ${#files[@]} -eq 0 ]; then
  echo "No $project files for $runner job $slice."
  exit 0
fi
mkdir -p "$runner_temp/durations"
report="$runner_temp/durations/$RUNNER_OS-$project-$runner-${slice%/*}.json"
npm run "test:$project" -- "${files[@]}" --reporter=verbose --reporter=json \
  --outputFile.json="$report" "$@"
node --import tsx scripts/test/ci-files.ts compact-report "$report"
