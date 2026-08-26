#!/usr/bin/env bash
set -euo pipefail

VERSION=$(grep -o '"version": *"[^"]*"' manifest.json | head -1 | cut -d'"' -f4)
OUTFILE="DogEar_${VERSION}.zip"

if [[ -e "$OUTFILE" ]]; then
    echo "Error: $OUTFILE already exists. Bump the version in manifest.json first." >&2
    exit 1
fi

git ls-files -z | xargs -0 zip -r "$OUTFILE" -
echo "Created $OUTFILE"
