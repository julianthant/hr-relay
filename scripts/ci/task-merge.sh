set -euo pipefail

if [[ -z "${DEVELOPMENT:-}" ]] || ! base=$(git rev-parse --verify --end-of-options "${DEVELOPMENT}^{commit}"); then
  echo "::error::Development commit unavailable. Check the checkout and fetched objects."
  exit 1
fi

echo "Task merge with development at \`$base\`" >> "$GITHUB_STEP_SUMMARY"
git update-ref refs/remotes/origin/development "$base"
git -c user.name=CI -c user.email=ci@example.invalid merge --no-ff --no-edit "$base" || {
  status=$?
  if [[ $status == 1 ]] && unmerged=$(git ls-files --unmerged) && [[ -n "$unmerged" ]]; then
    echo "::error::Task merge conflict. Merge development into your task branch and push again."
  else
    echo "::error::Git failed to merge the task with $base (exit $status). Check the checkout, fetched objects and Git diagnostics."
  fi
  exit 1
}

merged=$(git rev-parse --verify HEAD)
echo "development=$base" >> "$GITHUB_OUTPUT"
echo "merged=$merged" >> "$GITHUB_OUTPUT"
