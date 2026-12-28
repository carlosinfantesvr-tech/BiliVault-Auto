import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDriveFolderPath,
  buildVideoFilename,
  canonicalizeSourceUrl,
  computeRetrySchedule,
  quickOrganizeVideoMetadata,
} from '../src/shared/catalog.ts';
import { bilivaultConnector } from '../server/connectors/bilivaultConnector.ts';
import { parseCatalogManifest } from '../server/explorer.ts';
import { isPrivateIp, resolveSafeChildPath, validateSafeExternalUrl } from '../server/security.ts';
import { PipelineWorker } from '../server/worker.ts';

async function run() {
  console.log('Running Billy Vault Auto pipeline verification tests...');

  // 1. Canonical URL & duplicate detection
  const c1 = canonicalizeSourceUrl('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007');
  const c2 = canonicalizeSourceUrl('https://m.bilibili.com/video/BV1xx411c7mD');
  assert.equal(c1, c2, 'Canonical URLs must deduplicate across mobile/desktop hosts and tracking params');

  // 2. Manifest parsing & deduplication
  const manifest = await parseCatalogManifest([
    'https://www.bilibili.com/video/BV1xx411c7mD/ | Double Lift | Card Magic',
    'https://m.bilibili.com/video/BV1xx411c7mD | Duplicate Entry | Card Magic',
    'https://example.org/coin-palm.mp4 | Classic Palm | Coin Magic',
  ].join('\n'));
  assert.equal(manifest.items.length, 2, 'Manifest must keep only 2 unique entries');
  assert.equal(manifest.duplicatesSkipped, 1, 'Manifest must detect 1 duplicate');

  // 3. Filename sanitization & Drive path mapping
  const fname = buildVideoFilename(4, 'Card Control: "Top" / Peek?', 'BV1test');
  assert.ok(!fname.includes('/'), 'Filename must not contain slash');
  assert.ok(fname.endsWith('.mp4'), 'Filename must end with .mp4');
  assert.equal(buildDriveFolderPath('Learn Some Magic', 'Card Magic', 'Controls'), 'Learn Some Magic/Card Magic/Controls');

  // 4. Path traversal guard
  assert.equal(resolveSafeChildPath('/tmp/bv', '../../etc/passwd'), '/tmp/bv/passwd');

  // 5. SSRF private IP checks
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('10.1.2.3'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  const blocked = await validateSafeExternalUrl('https://127.0.0.1/admin');
  assert.equal(blocked.ok, false, 'Loopback URL must be rejected');

  // 6. Mandatory 3-pass retry schedule
  const p1 = computeRetrySchedule(0, 0, 5);
  const p2 = computeRetrySchedule(2, 1, 5);
  const p3 = computeRetrySchedule(4, 2, 5);
  const pf = computeRetrySchedule(5, 3, 5);
  assert.equal(p1.shouldRetry, true);
  assert.equal(p1.nextPass, 1);
  assert.equal(p2.nextPass, 2);
  assert.equal(p3.nextPass, 3);
  assert.equal(pf.shouldRetry, false);

  // 7. Connector metadata & safe credential flag
  assert.equal(bilivaultConnector.id, 'bilivault');
  assert.equal(typeof bilivaultConnector.hasCredentials(), 'boolean');

  // 8. Pause + externalId deduplication guard (no duplicate Drive uploads)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-test-'));
  try {
    const w = new PipelineWorker(path.join(tmpDir, 'dl'), path.join(tmpDir, 'state'));
    const r1 = w.enqueueJobs(
      'u1',
      [
        {
          videoId: 'v1',
          externalId: 'BV1DupTest',
          title: 'Test Magic',
          sourceUrl: 'https://www.bilibili.com/video/BV1DupTest/',
          category: 'Card Magic',
          subcategory: '',
          orderIndex: 1,
          status: 'VERIFIED',
        },
      ],
      { autoStart: false },
    );
    assert.equal(r1.enqueued, 1);
    w.pause();
    const r2 = w.enqueueJobs(
      'u1',
      [
        {
          videoId: 'v2_other_id',
          externalId: 'BV1DupTest',
          title: 'Test Magic Duplicate',
          sourceUrl: 'https://www.bilibili.com/video/BV1DupTest/',
          category: 'Card Magic',
          subcategory: '',
          orderIndex: 2,
        },
      ],
      { autoStart: false },
    );
    assert.equal(r2.enqueued, 0, 'Duplicate externalId must not be enqueued again after pause');
    assert.equal(r2.skipped, 1);

    // 9. Engine config clamping, mode switching & cloud snapshot fields
    const cfg = w.setEngineConfig({ engineMode: 'turbo', maxConcurrency: 99 });
    assert.equal(cfg.engineMode, 'turbo');
    assert.equal(cfg.maxConcurrency, 6, 'maxConcurrency must clamp to 6');
    const snap = w.getSnapshot('u1');
    assert.equal(snap.engineMode, 'turbo');
    assert.equal(snap.maxConcurrency, 6);
    assert.equal(typeof snap.driveOfflineConfigured, 'boolean');
    assert.equal(snap.jobs[0].downloadProgressPct, 100);
    assert.equal(snap.jobs[0].uploadProgressPct, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 10. Instant magic metadata organizer (channel 3537119205132569 patterns)
  const o1 = quickOrganizeVideoMetadata('Borrowed Deck Project by Dani DaOrtiz');
  assert.equal(o1.category, 'Card Magic');
  assert.equal(o1.subcategory, 'Dani DaOrtiz');
  assert.equal(o1.needsReview, false);

  const o2 = quickOrganizeVideoMetadata('Benjamin Earl - New Theory Switching');
  assert.equal(o2.category, 'Card Magic');
  assert.equal(o2.subcategory, 'Benjamin Earl');

  const o3 = quickOrganizeVideoMetadata('ACAAN Masterclass Tutorial');
  assert.equal(o3.category, 'Card Magic');
  assert.equal(o3.subcategory, 'ACAAN');

  console.log('ALL PIPELINE TESTS PASSED (10/10).');
}

void run();
