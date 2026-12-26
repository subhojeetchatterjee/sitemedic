#!/usr/bin/env bash
# Prints the release notes for a tag (cli-v1.2.3 or vscode-v1.2.3): the section
# for that version from the package's CHANGELOG.md, then links to the registry.
# Usage: release-notes.sh <tag>
set -euo pipefail
tag="$1"
case "$tag" in
  cli-v*)    dir=cli;    version="${tag#cli-v}" ;;
  vscode-v*) dir=vscode; version="${tag#vscode-v}" ;;
  *) echo "unknown tag: $tag" >&2; exit 1 ;;
esac

# The lines after "## <version>" (or "## <version> — date") up to the next "## ".
section="$(awk -v v="$version" '
  /^## / { if (found) exit; if ($0 == "## " v || index($0, "## " v " ") == 1) { found = 1; next } }
  found
' "$dir/CHANGELOG.md" | sed -e '/./,$!d')"

if [ -n "$section" ]; then
  printf '%s\n' "$section"
else
  echo "See [$dir/CHANGELOG.md](https://github.com/${GITHUB_REPOSITORY:-subhojeetchatterjee/sitemedic}/blob/$tag/$dir/CHANGELOG.md)."
fi
echo
if [ "$dir" = cli ]; then
  echo "**Install:** \`npm install -D sitemedic@$version\` · [npm](https://www.npmjs.com/package/sitemedic/v/$version)"
else
  echo "**Install:** search for SiteMedic in VS Code's Extensions view, or use the \`.vsix\` below · [Marketplace](https://marketplace.visualstudio.com/items?itemName=subhojeet.sitemedic-vscode)"
fi
