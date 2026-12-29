import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDriveFolderPath,
  buildVideoFilename,
  canonicalizeSourceUrl,
  classifyPipelineError,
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

  // 11. Error classification (permanent vs quota vs auth vs stalled vs temporary)
  assert.equal(classifyPipelineError('HTTP 401: invalid_grant'), 'auth');
  assert.equal(classifyPipelineError('Google Drive HTTP 403: storageQuotaExceeded'), 'quota');
  assert.equal(classifyPipelineError('Watchdog: tarea bloqueada sin progreso durante 95s'), 'stalled');
  assert.equal(classifyPipelineError('No se encontró un identificador BV válido', 404), 'permanent');
  assert.equal(classifyPipelineError('fetch failed: ECONNRESET', 503), 'temporary');
  assert.equal(classifyPipelineError('Bilibili /view respondió HTTP 412.', 412), 'temporary');
  assert.equal(classifyPipelineError('Bilibili /playurl rechazado por anti-bot (HTTP 412 / código -412) para BV1x.', 412), 'temporary');

  // 12-15. Restart auto-resume, watchdog orphan/inconsistency recovery, source registration & telemetry
  const tmpAuto = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-auto-'));
  try {
    const dlDir = path.join(tmpAuto, 'dl');
    const stDir = path.join(tmpAuto, 'state');
    fs.mkdirSync(dlDir, { recursive: true });
    fs.mkdirSync(stDir, { recursive: true });
    const fakeTempFile = path.join(dlDir, '002 - Ready [BV2Ready].mp4');
    fs.writeFileSync(fakeTempFile, Buffer.alloc(1024, 1));

    const statePath = path.join(stDir, 'worker-queue.json');
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: 'running',
        automationEnabled: true,
        scheduleIntervalMinutes: 60,
        jobs: [
          {
            ownerUid: 'u1',
            videoId: 'v_dl',
            externalId: 'BV1DL',
            title: 'Downloading Interrupted',
            sourceUrl: 'https://www.bilibili.com/video/BV1DL/',
            category: 'Card Magic',
            subcategory: '',
            filename: '001 - DL [BV1DL].mp4',
            orderIndex: 1,
            rootFolderName: 'Learn Some Magic',
            status: 'DOWNLOADING',
            progressPct: 40,
            bytesDownloaded: 400,
            totalBytes: 1000,
            retryCount: 0,
            retryPass: 0,
            maxRetries: 5,
            lockedBy: 'old_pid_123',
            updatedAt: new Date(Date.now() - 120_000).toISOString(),
          },
          {
            ownerUid: 'u1',
            videoId: 'v_ul',
            externalId: 'BV2Ready',
            title: 'Uploading Interrupted',
            sourceUrl: 'https://www.bilibili.com/video/BV2Ready/',
            category: 'Card Magic',
            subcategory: '',
            filename: '002 - Ready [BV2Ready].mp4',
            orderIndex: 2,
            rootFolderName: 'Learn Some Magic',
            status: 'UPLOADING',
            progressPct: 50,
            bytesDownloaded: 1024,
            totalBytes: 1024,
            retryCount: 0,
            retryPass: 0,
            maxRetries: 5,
            tempFilePath: fakeTempFile,
            lockedBy: 'old_pid_123',
            updatedAt: new Date(Date.now() - 120_000).toISOString(),
          },
          {
            ownerUid: 'u1',
            videoId: 'v_ghost',
            externalId: 'BV3Ghost',
            title: 'Missing Temp Upload',
            sourceUrl: 'https://www.bilibili.com/video/BV3Ghost/',
            category: 'Card Magic',
            subcategory: '',
            filename: '003 - Ghost [BV3Ghost].mp4',
            orderIndex: 3,
            rootFolderName: 'Learn Some Magic',
            status: 'UPLOAD_PENDING',
            progressPct: 100,
            bytesDownloaded: 500,
            totalBytes: 500,
            retryCount: 0,
            retryPass: 0,
            maxRetries: 5,
            tempFilePath: path.join(dlDir, 'does-not-exist.mp4'),
            updatedAt: new Date().toISOString(),
          },
        ],
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const recoveredWorker = new PipelineWorker(dlDir, stDir);
    const rSnap = recoveredWorker.getSnapshot('u1');
    assert.equal(rSnap.status, 'running', 'Worker must auto-resume after restart when automationEnabled is true');
    assert.equal(rSnap.jobs.length, 3, 'No jobs may be lost during restart recovery');
    assert.equal(rSnap.jobs.find((j) => j.videoId === 'v_dl')?.status, 'RETRY_PENDING', 'Interrupted download must become RETRY_PENDING');
    assert.equal(rSnap.jobs.find((j) => j.videoId === 'v_ul')?.status, 'UPLOAD_PENDING', 'Interrupted upload with temp file must resume at UPLOAD_PENDING');

    const swept = recoveredWorker.runWatchdogSweep(Date.now());
    assert.ok(swept >= 1, 'Watchdog must repair UPLOAD_PENDING with missing temp file');
    assert.equal(recoveredWorker.getSnapshot('u1').jobs.find((j) => j.videoId === 'v_ghost')?.status, 'PENDING');
    assert.ok((recoveredWorker.getSnapshot('u1').stuckTasksRecovered ?? 0) >= 1);

    recoveredWorker.registerSources('u1', [
      { id: 'src_1', name: 'Main Space', url: 'https://space.bilibili.com/3537119205132569' },
    ]);
    const reloaded = new PipelineWorker(dlDir, stDir);
    const tSnap = reloaded.getSnapshot('u1');
    assert.equal(tSnap.registeredSourcesCount, 1, 'Registered sources must persist across restarts');
    assert.ok(tSnap.circuitBreakers?.source.state === 'closed');
    assert.ok(tSnap.circuitBreakers?.drive.state === 'closed');
    assert.equal(typeof tSnap.watchdogTimeoutSec, 'number');
    assert.equal(typeof tSnap.tasksPerMinute, 'number');
    assert.equal(typeof tSnap.downloadBytesPerSecond, 'number');
    assert.equal(typeof tSnap.uploadBytesPerSecond, 'number');

    // 16. Auto engine mode, benchmark stats, plain-Spanish headline & exact status counts
    reloaded.setEngineConfig({ engineMode: 'auto' });
    const autoSnap = reloaded.getSnapshot('u1');
    assert.equal(autoSnap.engineMode, 'auto', 'auto engine mode must be supported');
    assert.ok(Array.isArray(autoSnap.engineStats) && autoSnap.engineStats.length >= 4, 'engineStats must expose measured records');
    assert.ok(typeof autoSnap.statusHeadline === 'string' && autoSnap.statusHeadline.length > 0, 'statusHeadline must be populated');
    assert.equal(typeof autoSnap.pendingCount, 'number');
    assert.equal(typeof autoSnap.waitingUploadCount, 'number');
    assert.equal(typeof autoSnap.completedCount, 'number');
    assert.equal(typeof autoSnap.retryingCount, 'number');
    assert.equal(typeof autoSnap.failedCount, 'number');
    assert.ok(autoSnap.estimatedSecondsRemaining === null || typeof autoSnap.estimatedSecondsRemaining === 'number');

    // 17. Single bad video failing repeatedly must NOT open global sourceBreaker
    const tmpIso = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-iso-'));
    try {
      const isoDl = path.join(tmpIso, 'dl');
      const isoSt = path.join(tmpIso, 'state');
      const isoWorker = new PipelineWorker(isoDl, isoSt);
      isoWorker.enqueueJobs(
        'u1',
        [
          {
            videoId: 'bad_1',
            externalId: 'BV1BadOne',
            title: 'Bad Video',
            sourceUrl: 'https://www.bilibili.com/video/BV1BadOne/',
            category: 'Card Magic',
            subcategory: '',
            orderIndex: 1,
          },
          {
            videoId: 'good_2',
            externalId: 'BV2GoodTwo',
            title: 'Healthy Video',
            sourceUrl: 'https://www.bilibili.com/video/BV2GoodTwo/',
            category: 'Card Magic',
            subcategory: '',
            orderIndex: 2,
          },
        ],
        { autoStart: false },
      );

      // Simulate 5 repeated temporary failures on the SAME video
      const wAny = isoWorker as unknown as {
        jobs: Map<string, { status: string; retryCount: number; retryPass: number; maxRetries: number; lockedBy?: string; bytesDownloaded: number; progressPct: number; filename: string }>;
        jobAbortControllers: Map<string, AbortController>;
        jobExecTokens: Map<string, { token: symbol; direction: 'download' | 'upload' }>;
        jobLastProgressAt: Map<string, number>;
        activeDownloads: number;
        lastGlobalProgressAt: number;
        status: string;
        scheduleRetry: (job: unknown, phase: string, errMessage: string, statusCode?: number) => void;
      };
      const badJob = wAny.jobs.get('u1::bad_1')!;
      for (let i = 0; i < 6; i += 1) {
        wAny.scheduleRetry(badJob, 'download', 'Watchdog: ola curl sin datos nuevos durante 35s.');
      }
      assert.equal(badJob.status, 'FAILED_FINAL', 'Repeatedly failing video must eventually be marked FAILED_FINAL');
      assert.equal(
        isoWorker.getSnapshot('u1').circuitBreakers?.source.state,
        'closed',
        'Single bad video must NEVER open global source circuit breaker and block healthy videos',
      );
      assert.equal(
        isoWorker.getSnapshot('u1').jobs.find((j) => j.videoId === 'good_2')?.status,
        'PENDING',
        'Healthy sibling video must remain ready in queue',
      );

      // 18-19. 2-stage watchdog: Stage 1 aborts, Stage 2 force-reclaims wedged slot & clears repeated .part stall
      const goodJob = wAny.jobs.get('u1::good_2')!;
      const goodKey = 'u1::good_2';
      const partialPath = path.join(isoDl, `${goodJob.filename}.part`);
      const metaPath = `${partialPath}.meta`;
      fs.writeFileSync(partialPath, Buffer.alloc(2048, 7));
      fs.writeFileSync(metaPath, JSON.stringify({ totalBytes: 8192, chunkSize: 2048, completed: [0] }));

      const stuckCtrl = new AbortController();
      const stuckToken = Symbol('stuck');
      goodJob.status = 'DOWNLOADING';
      goodJob.lockedBy = 'w_test';
      goodJob.bytesDownloaded = 2048;
      goodJob.progressPct = 29;
      wAny.status = 'running';
      wAny.activeDownloads = 1;
      wAny.jobAbortControllers.set(goodKey, stuckCtrl);
      wAny.jobExecTokens.set(goodKey, { token: stuckToken, direction: 'download' });
      wAny.jobLastProgressAt.set(goodKey, Date.now() - 120_000);
      wAny.lastGlobalProgressAt = Date.now() - 120_000;

      // 20. Honest zero-speed ETA: must be null when active job is stalled at 0 B/s
      const stalledSnap = isoWorker.getSnapshot('u1');
      assert.equal(stalledSnap.estimatedSecondsRemaining, null, 'ETA must be null (never growing hours) when stalled at 0 B/s');
      assert.ok(stalledSnap.statusHeadline?.includes('0 B/s'), 'Headline must explicitly report 0 B/s stall');

      // Stage 1: aborts controller cleanly
      const stage1Recovered = isoWorker.runWatchdogSweep(Date.now(), 60_000);
      assert.ok(stage1Recovered >= 1);
      assert.equal(stuckCtrl.signal.aborted, true, 'Stage 1 must abort the stalled controller');

      // Stage 2: simulate hung promise refusing to settle 12s after abort
      isoWorker.runWatchdogSweep(Date.now() + 12_000, 60_000);
      assert.equal(wAny.activeDownloads, 0, 'Stage 2 must force-reclaim leaked activeDownloads slot');
      assert.equal(goodJob.lockedBy, undefined, 'Stage 2 must unlock the wedged job');
      assert.equal(goodJob.status, 'RETRY_PENDING', 'Stalled job must move cleanly to RETRY_PENDING');

      // Trigger a second identical stall at 2048 bytes -> must clean corrupt .part / .part.meta
      const ctrl2 = new AbortController();
      const tok2 = Symbol('stuck2');
      goodJob.status = 'DOWNLOADING';
      goodJob.lockedBy = 'w_test';
      goodJob.bytesDownloaded = 2048;
      wAny.activeDownloads = 1;
      wAny.jobAbortControllers.set(goodKey, ctrl2);
      wAny.jobExecTokens.set(goodKey, { token: tok2, direction: 'download' });
      wAny.jobLastProgressAt.set(goodKey, Date.now() - 120_000);
      isoWorker.runWatchdogSweep(Date.now(), 60_000);
      isoWorker.runWatchdogSweep(Date.now() + 12_000, 60_000);
      assert.equal(fs.existsSync(partialPath), false, 'Repeated stall at same byte offset must delete stuck .part file');
      assert.equal(fs.existsSync(metaPath), false, 'Repeated stall at same byte offset must delete stuck .part.meta file');
      assert.equal(wAny.activeDownloads, 0, 'Concurrency counter must return cleanly to 0');
    } finally {
      fs.rmSync(tmpIso, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpAuto, { recursive: true, force: true });
  }

  console.log('ALL PIPELINE TESTS PASSED (20/20).');
}

void run();
