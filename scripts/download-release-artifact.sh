#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail

if [[ $# != 1 || ! ${ARTIFACT_ID:-} =~ ^[1-9][0-9]*$ || ! ${ARTIFACT_SHA256:-} =~ ^[0-9a-f]{64}$ ]]; then
  echo '::error::Release artifact download requires a destination, artifact ID and upload SHA256.' >&2
  exit 1
fi
if [[ ! ${GITHUB_REPOSITORY:-} =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ || -z ${GH_TOKEN:-} ]]; then
  echo '::error::Release artifact download requires a GitHub repository and Actions read token.' >&2
  exit 1
fi

destination=$1
if [[ -e $destination || -L $destination ]]; then
  echo '::error::Release artifact download requires a fresh destination.' >&2
  exit 1
fi
parent=$(dirname -- "$destination")
mkdir -p -- "$parent"
staging=$(mktemp -d -- "$parent/.release-artifact.XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT
archive=$staging/archive.zip
endpoint="https://api.github.com/repos/$GITHUB_REPOSITORY/actions/artifacts/$ARTIFACT_ID/zip"

for attempt in 1 2 3 4; do
  echo "Downloading release artifact $ARTIFACT_ID (attempt $attempt/4)."
  if status=$(curl --disable --silent --location --max-redirs 3 --proto '=https' --proto-redir '=https' \
    --connect-timeout 10 --max-time 30 --header @- --output "$archive" --write-out '%{http_code}' \
    "$endpoint" <<< "Authorization: Bearer $GH_TOKEN"); then
    case "$status" in
      200) break ;;
      404 | 502 | 503 | 504)
        if [[ $attempt == 4 ]]; then
          echo "::error::Release artifact $ARTIFACT_ID remains unavailable after $attempt attempts (HTTP $status)." >&2
          exit 1
        fi
        delay=$((2 ** attempt))
        echo "::warning::Release artifact $ARTIFACT_ID unavailable (HTTP $status). Retrying in ${delay}s."
        sleep "$delay"
        ;;
      *)
        echo "::error::Release artifact $ARTIFACT_ID download failed (HTTP $status)." >&2
        exit 1
        ;;
    esac
  else
    echo "::error::Release artifact $ARTIFACT_ID download failed (curl exit $?)." >&2
    exit 1
  fi
done

# Check the archive before extraction. Integrity and extraction errors are terminal.
if ! (cd "$staging" && printf '%s  archive.zip\n' "$ARTIFACT_SHA256" | sha256sum --check --strict); then
  echo "::error::Release artifact $ARTIFACT_ID archive SHA256 verification failed." >&2
  exit 1
fi
mkdir -- "$staging/files"
unzip -q "$archive" -d "$staging/files"
if ! (cd "$staging/files" && sha256sum --check --strict SHA256SUMS); then
  echo "::error::Release artifact $ARTIFACT_ID asset SHA256 verification failed." >&2
  exit 1
fi
mv -T -- "$staging/files" "$destination"
echo "Verified release artifact $ARTIFACT_ID and its asset checksums."
