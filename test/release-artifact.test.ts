// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { test } from 'node:test';
import { sha256 } from '../scripts/security-policy.js';

const asset = new TextEncoder().encode('release asset');
const checksum = sha256(asset);
const badChecksum = '0'.repeat(64);

interface DownloadResult {
  readonly status: number | null;
  readonly requests: readonly string[];
  readonly materialized: boolean;
  readonly output: string;
}

function download(
  statuses: string,
  assetChecksum: string,
  validArchiveDigest: boolean,
): DownloadResult {
  const dir = mkdtempSync(join(tmpdir(), 'k-switch-release-download-'));
  try {
    const archive = zipSync({
      'asset.zip': asset,
      SHA256SUMS: new TextEncoder().encode(`${assetChecksum}  asset.zip\n`),
    });
    writeFileSync(join(dir, 'fixture.zip'), archive);
    writeFileSync(
      join(dir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
while [[ $1 != --output ]]; do shift; done
read -r status < "$FIXTURE_DIR/statuses"
sed -i '1d' "$FIXTURE_DIR/statuses"
printf '%s\n' "$status" >> "$FIXTURE_DIR/requests"
if [[ $status == 200 ]]; then cp "$FIXTURE_DIR/fixture.zip" "$2"; fi
printf '%s' "$status"
`,
      { mode: 0o700 },
    );
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(join(dir, 'statuses'), statuses);
    const destination = join(dir, 'verified');
    const result = spawnSync('bash', ['scripts/download-release-artifact.sh', destination], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        FIXTURE_DIR: dir,
        ARTIFACT_ID: '123',
        ARTIFACT_SHA256: validArchiveDigest ? sha256(archive) : badChecksum,
        GH_TOKEN: 'fixture-token',
        GITHUB_REPOSITORY: 'example/project',
      },
    });
    assert.equal(result.error, undefined);
    return {
      status: result.status,
      requests: readFileSync(join(dir, 'requests'), 'utf8').trim().split('\n'),
      materialized: existsSync(destination),
      output: result.stdout + result.stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test('release artifact download recovers from temporary absence and bounds repeated failures', () => {
  const recovered = download('404\n503\n200\n', checksum, true);
  assert.equal(recovered.status, 0, recovered.output);
  assert.deepEqual(recovered.requests, ['404', '503', '200']);
  assert.equal(recovered.materialized, true);
  assert.match(recovered.output, /HTTP 404.*Retrying/);

  const unavailable = download('404\n404\n404\n404\n200\n', checksum, true);
  assert.notEqual(unavailable.status, 0);
  assert.deepEqual(unavailable.requests, ['404', '404', '404', '404']);
  assert.equal(unavailable.materialized, false);
  assert.match(unavailable.output, /123 remains unavailable after 4 attempts/);
});

void test('release artifact download stops immediately on HTTP 403 or either checksum mismatch', () => {
  for (const [result, request, diagnostic] of [
    [download('403\n200\n', checksum, true), '403', /download failed \(HTTP 403\)/],
    [download('200\n200\n', checksum, false), '200', /archive SHA256 verification failed/],
    [download('200\n200\n', badChecksum, true), '200', /asset SHA256 verification failed/],
  ] as const) {
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.requests, [request]);
    assert.equal(result.materialized, false);
    assert.match(result.output, diagnostic);
    assert.doesNotMatch(result.output, /fixture-token/);
  }
});
