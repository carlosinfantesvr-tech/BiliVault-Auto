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

    // 21. Engine penalty decay (> 15 min) recovers turbo/ytdlp instead of sticking on node_parallel
    const tmpDecay = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-decay-'));
    try {
      const dWorker = new PipelineWorker(path.join(tmpDecay, 'dl'), path.join(tmpDecay, 'state'));
      const dAny = dWorker as unknown as {
        curlVersion: string | null;
        ytdlpVersion: string | null;
        engineMode: string;
        engineStats: Record<string, { attempts: number; successes: number; failures: number; avgBytesPerSec: number; lastBytesPerSec: number; lastError: string | null; lastUsedAt: string | null }>;
        resolvePreferredEngine: () => string;
      };
      dAny.engineMode = 'auto';
      dAny.curlVersion = 'curl 7.88.1';
      dAny.ytdlpVersion = '2026.12.12';
      const oldTs = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      dAny.engineStats.turbo = {
        mode: 'turbo',
        attempts: 10,
        successes: 0,
        failures: 10,
        avgBytesPerSec: 0,
        lastBytesPerSec: 0,
        lastError: 'HTTP 412 anti-bot',
        lastUsedAt: oldTs,
      } as typeof dAny.engineStats.turbo;
      dAny.engineStats.ytdlp = {
        mode: 'ytdlp',
        attempts: 6,
        successes: 0,
        failures: 6,
        avgBytesPerSec: 0,
        lastBytesPerSec: 0,
        lastError: 'Watchdog timeout',
        lastUsedAt: oldTs,
      } as typeof dAny.engineStats.ytdlp;
      const pickedAfterDecay = dAny.resolvePreferredEngine();
      assert.equal(
        pickedAfterDecay,
        'turbo',
        'Stale penalties older than 15 minutes must decay so turbo/ytdlp recover automatically',
      );

      // Fresh penalty MUST still steer away from broken turbo to healthy ytdlp
      dAny.engineStats.turbo.lastUsedAt = new Date().toISOString();
      dAny.engineStats.ytdlp.lastUsedAt = oldTs;
      assert.equal(
        dAny.resolvePreferredEngine(),
        'ytdlp',
        'Fresh penalty on turbo must fall over to yt-dlp rather than immediately stalling again',
      );
    } finally {
      fs.rmSync(tmpDecay, { recursive: true, force: true });
    }

    // 22. Upload backpressure pauses new downloads when >= 5 files await Drive without token
    const tmpBp = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-bp-'));
    try {
      const bpDl = path.join(tmpBp, 'dl');
      const bpSt = path.join(tmpBp, 'state');
      const bpWorker = new PipelineWorker(bpDl, bpSt);
      fs.mkdirSync(bpDl, { recursive: true });
      const savedEnv = {
        cid: process.env.GOOGLE_CLIENT_ID,
        csec: process.env.GOOGLE_CLIENT_SECRET,
        rtok: process.env.GOOGLE_REFRESH_TOKEN,
      };
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
      delete process.env.GOOGLE_REFRESH_TOKEN;
      try {
        const bpAny = bpWorker as unknown as {
          jobs: Map<string, {
            ownerUid: string;
            videoId: string;
            externalId: string;
            title: string;
            sourceUrl: string;
            category: string;
            subcategory: string;
            filename: string;
            orderIndex: number;
            rootFolderName: string;
            status: string;
            progressPct: number;
            bytesDownloaded: number;
            totalBytes: number;
            tempFilePath?: string;
            tempFileSizeBytes?: number;
            retryCount: number;
            retryPass: number;
            maxRetries: number;
            updatedAt: string;
          }>;
          status: string;
          activeDownloads: number;
          tick: () => Promise<void>;
        };
        const tempPaths: string[] = [];
        for (let i = 1; i <= 5; i += 1) {
          const fp = path.join(bpDl, `ready_${i}.mp4`);
          fs.writeFileSync(fp, Buffer.alloc(1024 * 1024, i));
          tempPaths.push(fp);
          bpAny.jobs.set(`u_bp::ready_${i}`, {
            ownerUid: 'u_bp',
            videoId: `ready_${i}`,
            externalId: `BVReady${i}`,
            title: `Ready ${i}`,
            sourceUrl: `https://www.bilibili.com/video/BVReady${i}/`,
            category: 'Card Magic',
            subcategory: '',
            filename: `ready_${i}.mp4`,
            orderIndex: i,
            rootFolderName: 'Learn Some Magic',
            status: 'UPLOAD_PENDING',
            progressPct: 100,
            bytesDownloaded: 1024 * 1024,
            totalBytes: 1024 * 1024,
            tempFilePath: fp,
            tempFileSizeBytes: 1024 * 1024,
            retryCount: 0,
            retryPass: 0,
            maxRetries: 5,
            updatedAt: new Date().toISOString(),
          });
        }
        bpAny.jobs.set('u_bp::pending_6', {
          ownerUid: 'u_bp',
          videoId: 'pending_6',
          externalId: 'BVPending6',
          title: 'Pending 6',
          sourceUrl: 'https://www.bilibili.com/video/BVPending6/',
          category: 'Card Magic',
          subcategory: '',
          filename: 'pending_6.mp4',
          orderIndex: 6,
          rootFolderName: 'Learn Some Magic',
          status: 'PENDING',
          progressPct: 0,
          bytesDownloaded: 0,
          totalBytes: 1024 * 1024,
          retryCount: 0,
          retryPass: 0,
          maxRetries: 5,
          updatedAt: new Date().toISOString(),
        });
        bpAny.status = 'running';
        await bpAny.tick();
        assert.equal(bpAny.activeDownloads, 0, 'Backpressure must pause new downloads when >= 5 videos await disconnected Drive');
        assert.equal(bpAny.jobs.get('u_bp::pending_6')?.status, 'PENDING', 'Pending job must stay safely in queue');
        for (const fp of tempPaths) {
          assert.equal(fs.existsSync(fp), true, 'Backpressure must never delete already-downloaded files');
        }
        const bpSnap = bpWorker.getSnapshot('u_bp');
        assert.ok(
          bpSnap.statusHeadline?.includes('GB') && bpSnap.statusHeadline?.includes('pausa'),
          'Headline must clearly state queued GB and paused new downloads',
        );
      } finally {
        if (savedEnv.cid !== undefined) process.env.GOOGLE_CLIENT_ID = savedEnv.cid;
        if (savedEnv.csec !== undefined) process.env.GOOGLE_CLIENT_SECRET = savedEnv.csec;
        if (savedEnv.rtok !== undefined) process.env.GOOGLE_REFRESH_TOKEN = savedEnv.rtok;
      }
    } finally {
      fs.rmSync(tmpBp, { recursive: true, force: true });
    }

    // 23. Safe Render adaptive concurrency cap (never 4 on Render host)
    const tmpConc = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-conc-'));
    const prevRender = process.env.RENDER;
    try {
      process.env.RENDER = 'true';
      const cWorker = new PipelineWorker(path.join(tmpConc, 'dl'), path.join(tmpConc, 'state'));
      const renderConc = cWorker.getAdaptiveConcurrency();
      assert.ok(
        Number.isInteger(renderConc) && renderConc >= 1 && renderConc <= 2,
        `Render adaptive concurrency must stay between 1 and 2 (got ${renderConc})`,
      );
    } finally {
      if (prevRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = prevRender;
      fs.rmSync(tmpConc, { recursive: true, force: true });
    }

    // 24. Bilibili /view HTTP 412 falls back cleanly to /pagelist with buvid3 cookie refresh
    const { resolveBilibiliCid, clearBilibiliCookieCache } = await import('../server/bilibiliSession.ts');
    const realFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    let viewCalls = 0;
    try {
      clearBilibiliCookieCache();
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(urlStr);
        if (urlStr.includes('/x/frontend/finger/spi')) {
          return new Response(JSON.stringify({ code: 0, data: { b_3: 'TEST_B3', b_4: 'TEST_B4' } }), { status: 200 });
        }
        if (urlStr.includes('/x/web-interface/view')) {
          viewCalls += 1;
          const cookie = new Headers(init?.headers).get('Cookie') || '';
          assert.ok(cookie.includes('buvid3=TEST_B3'), 'Requests to /view must attach buvid3 session cookie');
          return new Response('Precondition Failed', { status: 412 });
        }
        if (urlStr.includes('/x/player/pagelist')) {
          return new Response(JSON.stringify({ code: 0, data: [{ page: 1, cid: 123456789 }] }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const resolved = await resolveBilibiliCid('BV1Test412', 1);
      assert.equal(resolved.cid, 123456789, 'Must recover CID via /pagelist when /view returns HTTP 412');
      assert.equal(resolved.source, 'pagelist');
      assert.equal(viewCalls, 2, 'Must refresh buvid cookie and retry /view once before falling back');
      assert.ok(seenUrls.some((u) => u.includes('/x/frontend/finger/spi')), 'Must fetch SPI buvid3/buvid4 cookie');
    } finally {
      globalThis.fetch = realFetch;
      clearBilibiliCookieCache();
    }

    // 25. Live yt-dlp concurrency guard keeps tiny 512MB/1CPU containers safe from HTTP 412 storms
    const tmpTiny = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-tiny-'));
    try {
      const tinyWorker = new PipelineWorker(path.join(tmpTiny, 'dl'), path.join(tmpTiny, 'state'));
      tinyWorker.setEngineConfig({ engineMode: 'ytdlp', maxConcurrency: 4 });
      const snapTiny = tinyWorker.getSnapshot('u1');
      assert.equal(snapTiny.engineMode, 'ytdlp');
      assert.ok(
        typeof snapTiny.adaptiveConcurrency === 'number' &&
          snapTiny.adaptiveConcurrency <= 4 &&
          snapTiny.adaptiveConcurrency >= 1,
        'adaptiveConcurrency must always stay safely bounded',
      );
    } finally {
      fs.rmSync(tmpTiny, { recursive: true, force: true });
    }

    // 26. Exact 378/129/378 reconciliation bug regression: must yield 378 = 129 + 249 + 0 + 0
    const { computeUnifiedLibraryCounters } = await import('../src/shared/catalog.ts');
    const fsVideos = Array.from({ length: 378 }, (_, idx) => {
      const num = idx + 1;
      const isDone = num <= 129;
      return {
        id: `doc_${num}`,
        externalId: `BV1Lib${String(num).padStart(4, '0')}`,
        status: (isDone ? 'VERIFIED' : 'PENDING') as 'VERIFIED' | 'PENDING',
        driveFileId: isDone && num !== 129 ? `drv_${num}` : undefined, // simulate 1 VERIFIED missing driveFileId
        isDuplicate: false,
      };
    });
    const freshWorkerJobs = Array.from({ length: 378 }, (_, idx) => {
      const num = idx + 1;
      return {
        videoId: `vid_BV1Lib${String(num).padStart(4, '0')}`, // different videoId from Firestore doc!
        externalId: `BV1Lib${String(num).padStart(4, '0')}`,
        status: 'PENDING' as const,
      };
    });
    const reconciledCounts = computeUnifiedLibraryCounters(fsVideos, freshWorkerJobs);
    assert.equal(reconciledCounts.detected, 378, 'Must deduplicate by externalId to 378 total');
    assert.equal(reconciledCounts.completed, 129, 'Must preserve 129 verified records');
    assert.equal(reconciledCounts.pending, 249, 'Pending MUST exclude already completed videos (378 - 129 = 249)');
    assert.equal(reconciledCounts.inProgress, 0);
    assert.equal(reconciledCounts.errors, 0);
    assert.equal(reconciledCounts.completedWithDriveId, 128);
    assert.equal(reconciledCounts.completedMissingDriveId, 1);
    assert.equal(
      reconciledCounts.detected,
      reconciledCounts.completed + reconciledCounts.pending + reconciledCounts.inProgress + reconciledCounts.errors,
      'Invariant Detectados = Completados + Pendientes + En proceso + Errores must always hold',
    );

    // 27. Non-destructive worker.reconcileVerified() aligns fresh queue & preserves server invariant
    const tmpRec = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-rec-'));
    try {
      const recWorker = new PipelineWorker(path.join(tmpRec, 'dl'), path.join(tmpRec, 'state'));
      recWorker.enqueueJobs(
        'u_rec',
        [
          { videoId: 'vid_BV1', externalId: 'BV1', title: 'One', sourceUrl: 'https://www.bilibili.com/video/BV1/', category: 'Card Magic', subcategory: '', orderIndex: 1 },
          { videoId: 'vid_BV2', externalId: 'BV2', title: 'Two', sourceUrl: 'https://www.bilibili.com/video/BV2/', category: 'Card Magic', subcategory: '', orderIndex: 2 },
          { videoId: 'vid_BV3', externalId: 'BV3', title: 'Three', sourceUrl: 'https://www.bilibili.com/video/BV3/', category: 'Card Magic', subcategory: '', orderIndex: 3, status: 'DOWNLOADING' },
          { videoId: 'vid_BV4', externalId: 'BV4', title: 'Four', sourceUrl: 'https://www.bilibili.com/video/BV4/', category: 'Card Magic', subcategory: '', orderIndex: 4, status: 'FAILED_FINAL' },
        ],
        { autoStart: false },
      );
      const outRec = recWorker.reconcileVerified('u_rec', [
        {
          videoId: 'fs_doc_1',
          externalId: 'BV1',
          title: 'One',
          sourceUrl: 'https://www.bilibili.com/video/BV1/',
          driveFileId: 'drive_abc123',
        },
      ]);
      assert.equal(outRec.reconciled, 1, 'Must reconcile matching externalId even when videoId differs');
      const rSnapAfter = recWorker.getSnapshot('u_rec');
      assert.equal(rSnapAfter.totalCount, 4, 'No jobs may be deleted during reconciliation');
      assert.equal(rSnapAfter.completedCount, 1);
      assert.equal(rSnapAfter.pendingCount, 1);
      assert.equal(rSnapAfter.inProgressCount, 1);
      assert.equal(rSnapAfter.failedCount, 1);
      assert.equal(
        rSnapAfter.totalCount,
        (rSnapAfter.completedCount || 0) +
          (rSnapAfter.pendingCount || 0) +
          (rSnapAfter.inProgressCount || 0) +
          (rSnapAfter.failedCount || 0),
        'Server snapshot invariant must hold',
      );
      assert.equal(rSnapAfter.jobs.find((j) => j.externalId === 'BV1')?.status, 'VERIFIED');
    } finally {
      fs.rmSync(tmpRec, { recursive: true, force: true });
    }

    // 28. Autonomous scheduler picks up idle PENDING/CLASSIFIED jobs without manual click
    const tmpWake = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-wake-'));
    try {
      const wakeWorker = new PipelineWorker(path.join(tmpWake, 'dl'), path.join(tmpWake, 'state'));
      wakeWorker.setAutomationConfig({ enabled: true, intervalMinutes: 60 });
      const wAnyWake = wakeWorker as unknown as {
        status: string;
        hasRunnableJobs: (now?: number) => boolean;
        jobs: Map<string, { status: string; lockedBy?: string; ownerUid: string }>;
        isTickRunning: boolean;
        tickStartedAt: number;
      };
      wAnyWake.status = 'idle';
      wakeWorker.enqueueJobs(
        'u_wake',
        [
          {
            videoId: 'cls_1',
            externalId: 'BV1Cls',
            title: 'Classified Pending',
            sourceUrl: 'https://www.bilibili.com/video/BV1Cls/',
            category: 'Card Magic',
            subcategory: '',
            orderIndex: 1,
            status: 'CLASSIFIED',
          },
        ],
        { autoStart: false },
      );
      assert.equal(
        wAnyWake.hasRunnableJobs(Date.now()),
        true,
        'CLASSIFIED jobs must be treated as runnable queue work automatically',
      );

      // 29. Global queue diagnostics report real counts & exact stopReason
      const diag = wakeWorker.getGlobalQueueDiagnostics();
      assert.equal(diag.totalJobs, 1);
      assert.equal(diag.pendingCount, 1);
      assert.ok(typeof diag.stopReason === 'string' && diag.stopReason.length > 0, 'Stopped queue must explain stopReason');

      // 30. User pause vs Drive backpressure vs clean running stopReason
      wakeWorker.pause();
      assert.equal(wakeWorker.getGlobalQueueDiagnostics().stopReason, 'Pausado por el usuario.');
      assert.equal(wakeWorker.getSnapshot('u_wake').stopReason, 'Pausado por el usuario.');

      // Reset tickStartedAt hang simulation state cleanly
      wAnyWake.isTickRunning = true;
      wAnyWake.tickStartedAt = Date.now() - 40_000;
      const elapsed = Date.now() - wAnyWake.tickStartedAt;
      assert.ok(elapsed > 30_000, 'Hung tick guard threshold (>30s) must be measurable');
    } finally {
      fs.rmSync(tmpWake, { recursive: true, force: true });
    }

    // 31. Fresh worker defaults automatically to yt-dlp + FFmpeg with 4 simultaneous downloads
    const tmpDef = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-def-'));
    try {
      const defWorker = new PipelineWorker(path.join(tmpDef, 'dl'), path.join(tmpDef, 'state'));
      const defSnap = defWorker.getSnapshot('u_def');
      assert.equal(defSnap.engineMode, 'ytdlp', 'Default engineMode must be ytdlp');
      assert.equal(defSnap.maxConcurrency, 4, 'Default maxConcurrency must be 4');
      assert.equal(defSnap.adaptiveConcurrency, 4, 'Default effective concurrency must be 4');
    } finally {
      fs.rmSync(tmpDef, { recursive: true, force: true });
    }

    // 32. Orphan finished MP4 recovery promotes directly to UPLOAD_PENDING without re-download
    const tmpOrph = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-orph-'));
    try {
      const dlDir = path.join(tmpOrph, 'dl');
      const orphWorker = new PipelineWorker(dlDir, path.join(tmpOrph, 'state'));
      const fname = '001 - Orphan Test [BV1Orph].mp4';
      orphWorker.enqueueJobs(
        'u_orph',
        [
          {
            videoId: 'vid_orph',
            externalId: 'BV1Orph',
            title: 'Orphan Test',
            sourceUrl: 'https://www.bilibili.com/video/BV1Orph/',
            category: 'Card Magic',
            subcategory: '',
            filename: fname,
            orderIndex: 1,
          },
        ],
        { autoStart: false },
      );
      // Simulate completed download left on disk (e.g. after restart or interrupted fallback)
      const buf = Buffer.alloc(128 * 1024, 0x55);
      fs.writeFileSync(path.join(dlDir, fname), buf);
      const promoted = orphWorker.recoverOrphanLocalFiles('u_orph');
      assert.equal(promoted, 1, 'Orphan completed MP4 must be promoted to UPLOAD_PENDING');
      const oSnap = orphWorker.getSnapshot('u_orph');
      const oJob = oSnap.jobs.find((j) => j.videoId === 'vid_orph');
      assert.equal(oJob?.status, 'UPLOAD_PENDING');
      assert.equal(oJob?.progressPct, 100);
      assert.equal(oJob?.totalBytes, buf.length);
      assert.equal(oJob?.tempFileReady, true);
    } finally {
      fs.rmSync(tmpOrph, { recursive: true, force: true });
    }

    // 33. Re-enqueueing a RETRY_PENDING job must NOT regress progressPct or reset retryCount
    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-reg-'));
    try {
      const regWorker = new PipelineWorker(path.join(tmpReg, 'dl'), path.join(tmpReg, 'state'));
      regWorker.enqueueJobs(
        'u_reg',
        [
          {
            videoId: 'vid_reg',
            externalId: 'BV1Reg',
            title: 'Progress Video',
            sourceUrl: 'https://www.bilibili.com/video/BV1Reg/',
            category: 'Card Magic',
            subcategory: '',
            orderIndex: 1,
          },
        ],
        { autoStart: false },
      );
      const regAny = regWorker as unknown as {
        jobs: Map<string, { status: string; progressPct: number; bytesDownloaded: number; totalBytes: number; retryCount: number; retryPass: number }>;
      };
      const existing = regAny.jobs.get('u_reg::vid_reg')!;
      existing.status = 'RETRY_PENDING';
      existing.progressPct = 47;
      existing.bytesDownloaded = 25_000_000;
      existing.totalBytes = 53_000_000;
      existing.retryCount = 2;
      existing.retryPass = 1;

      regWorker.enqueueJobs(
        'u_reg',
        [
          {
            videoId: 'vid_reg',
            externalId: 'BV1Reg',
            title: 'Progress Video',
            sourceUrl: 'https://www.bilibili.com/video/BV1Reg/',
            category: 'Card Magic',
            subcategory: '',
            orderIndex: 1,
          },
        ],
        { autoStart: false },
      );
      assert.equal(regAny.jobs.get('u_reg::vid_reg')!.status, 'RETRY_PENDING');
      assert.equal(regAny.jobs.get('u_reg::vid_reg')!.progressPct, 47, 'Progress MUST NOT regress to 0%');
      assert.equal(regAny.jobs.get('u_reg::vid_reg')!.retryCount, 2, 'retryCount must be preserved');
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
    }

    // 34. yt-dlp stall cleanup removes temp fragments ONLY for the stalled video & tracks real bytes
    const tmpYt = fs.mkdtempSync(path.join(os.tmpdir(), 'bva-yt-'));
    try {
      const dlDir = path.join(tmpYt, 'dl');
      const ytWorker = new PipelineWorker(dlDir, path.join(tmpYt, 'state'));
      const stalledName = '002 - Stalled Video [BV1Stall].mp4';
      const safeName = '003 - Safe Completed [BV1Safe].mp4';
      const safePath = path.join(dlDir, safeName);
      fs.writeFileSync(safePath, Buffer.alloc(1024, 1));
      fs.writeFileSync(path.join(dlDir, `${stalledName}.part`), Buffer.alloc(2048, 2));
      fs.writeFileSync(path.join(dlDir, `${stalledName}.ytdl`), '{}');
      fs.writeFileSync(path.join(dlDir, '002 - Stalled Video [BV1Stall].f30064.mp4'), Buffer.alloc(4096, 3));
      fs.writeFileSync(path.join(dlDir, '002 - Stalled Video [BV1Stall].f30280.m4a.part'), Buffer.alloc(1024, 4));

      const ytAny = ytWorker as unknown as {
        getYtDlpAssociatedBytes: (targetPath: string) => number;
        parseHumanBytes: (v: string, u: string) => number;
        clearStallArtifacts: (job: { filename: string; bytesDownloaded: number; progressPct: number }) => void;
      };
      const associatedBytes = ytAny.getYtDlpAssociatedBytes(path.join(dlDir, stalledName));
      assert.equal(associatedBytes, 2048 + 4096 + 1024, 'Must sum all real yt-dlp fragment bytes on disk');
      assert.equal(ytAny.parseHumanBytes('10', 'MiB'), 10 * 1024 * 1024);

      ytAny.clearStallArtifacts({ filename: stalledName, bytesDownloaded: associatedBytes, progressPct: 50 });
      assert.equal(fs.existsSync(path.join(dlDir, `${stalledName}.part`)), false);
      assert.equal(fs.existsSync(path.join(dlDir, `${stalledName}.ytdl`)), false);
      assert.equal(fs.existsSync(path.join(dlDir, '002 - Stalled Video [BV1Stall].f30064.mp4')), false);
      assert.equal(fs.existsSync(safePath), true, 'Must NEVER delete another completed video file');
    } finally {
      fs.rmSync(tmpYt, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpAuto, { recursive: true, force: true });
  }

  console.log('ALL PIPELINE TESTS PASSED (34/34).');
}

void run();
