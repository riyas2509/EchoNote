import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import {
  AudioDurationProbeError,
  isFfmpegAvailable,
  probeAudioDurationSeconds,
  type ProbeExecFileFn,
} from '../lib/audioUtils.ts';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ FAIL: ${name} -> ${err?.message || err}`);
    failed++;
  }
}

function generateRealAudioBuffer(
  ffmpegPath: string,
  ext: string,
  args: string[]
): Buffer {
  const tmpFile = path.join(os.tmpdir(), `echonote-gen-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
  try {
    execFileSync(ffmpegPath, ['-y', ...args, tmpFile], { stdio: 'pipe' });
    return fs.readFileSync(tmpFile);
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

function listProbeTempFiles(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('echonote-probe-'));
}

async function main() {
  console.log('==================================================================');
  console.log('EchoNote Phase 2 Stage 1: Authoritative Audio Duration Probe Tests');
  console.log('==================================================================');

  const ffmpegStatus = isFfmpegAvailable();
  const ffmpegPath = ffmpegStatus.path;
  assert.ok(ffmpegPath, 'ffmpeg-static / ffmpeg must be available to generate real media fixtures');

  const wavBuffer = generateRealAudioBuffer(ffmpegPath, '.wav', [
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5',
    '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1',
  ]);
  const mp3Buffer = generateRealAudioBuffer(ffmpegPath, '.mp3', [
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3.0',
    '-acodec', 'libmp3lame', '-b:a', '64k',
  ]);
  const webmBuffer = generateRealAudioBuffer(ffmpegPath, '.webm', [
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.0',
    '-c:a', 'libopus',
  ]);
  const oggOpusBuffer = generateRealAudioBuffer(ffmpegPath, '.ogg', [
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
    '-c:a', 'libopus',
  ]);

  const initialTempCount = listProbeTempFiles().length;

  await runTest('1. Valid WAV via FFprobe metadata extraction', async () => {
    const mockExec: ProbeExecFileFn = (_file, args, _opts, cb) => {
      assert.ok(fs.existsSync(args[args.length - 1]), 'temp audio file must exist during probe');
      cb(null, JSON.stringify({ format: { format_name: 'wav', duration: '2.500000' }, streams: [{ codec_type: 'audio', duration: '2.500000' }] }), '');
    };
    const res = await probeAudioDurationSeconds(wavBuffer, {
      mimeType: 'audio/wav',
      fileName: 'sample.wav',
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.strictEqual(res.durationSeconds, 2.5);
    assert.strictEqual(res.formatName, 'wav');
    assert.strictEqual(res.probeMethod, 'ffprobe');
  });

  await runTest('2. Valid MP3 via FFprobe metadata extraction', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(null, JSON.stringify({ format: { format_name: 'mp3', duration: '3.012' }, streams: [{ codec_type: 'audio' }] }), '');
    };
    const res = await probeAudioDurationSeconds(mp3Buffer, {
      mimeType: 'audio/mpeg',
      fileName: 'sample.mp3',
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.ok(Math.abs(res.durationSeconds - 3.012) < 0.001);
    assert.strictEqual(res.probeMethod, 'ffprobe');
  });

  await runTest('3. Headerless WebM/Opus falls back to real FFmpeg decode measurement', async () => {
    // Simulate ffprobe returning N/A duration (common for MediaRecorder WebM) and let real ffmpeg decode measure duration
    const realOrMockExec: ProbeExecFileFn = (file, args, opts, cb) => {
      if (file === '/mock/ffprobe') {
        return cb(
          null,
          JSON.stringify({ format: { format_name: 'matroska,webm', duration: 'N/A' }, streams: [{ codec_type: 'audio', duration: 'N/A' }] }),
          ''
        );
      }
      // Execute real ffmpeg-static binary
      execFile(file, args, opts, cb);
    };
    const res = await probeAudioDurationSeconds(webmBuffer, {
      mimeType: 'audio/webm;codecs=opus',
      fileName: 'recording.webm',
      ffprobePath: '/mock/ffprobe',
      ffmpegPath,
      execFileFn: realOrMockExec,
    });
    assert.ok(res.durationSeconds >= 1.8 && res.durationSeconds <= 2.3, `Expected ~2.0s, got ${res.durationSeconds}`);
    assert.strictEqual(res.probeMethod, 'ffmpeg_decode_fallback');
  });

  await runTest('4. Valid Ogg/Opus via FFmpeg decode fallback', async () => {
    const hybridExec: ProbeExecFileFn = (file, args, opts, cb) => {
      if (file === '/mock/ffprobe') {
        return cb(
          null,
          JSON.stringify({ format: { format_name: 'ogg', duration: 'N/A' }, streams: [{ codec_type: 'audio' }] }),
          ''
        );
      }
      execFile(file, args, opts, cb);
    };
    const res = await probeAudioDurationSeconds(oggOpusBuffer, {
      mimeType: 'audio/ogg;codecs=opus',
      fileName: 'clip.ogg',
      ffprobePath: '/mock/ffprobe',
      ffmpegPath,
      execFileFn: hybridExec,
    });
    assert.ok(res.durationSeconds >= 1.3 && res.durationSeconds <= 1.8, `Expected ~1.5s, got ${res.durationSeconds}`);
  });

  await runTest('5. Zero-duration media rejected with INVALID_DURATION', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(null, JSON.stringify({ format: { format_name: 'wav', duration: '0.000000' }, streams: [{ codec_type: 'audio', duration: '0.000000' }] }), '');
    };
    await assert.rejects(
      () => probeAudioDurationSeconds(wavBuffer, { mimeType: 'audio/wav', ffprobePath: '/mock/ffprobe', ffmpegPath: null, execFileFn: mockExec }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_DURATION'
    );
  });

  await runTest('6. Invalid or non-finite duration rejected with INVALID_DURATION', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(null, JSON.stringify({ format: { format_name: 'wav', duration: 'NaN' }, streams: [{ codec_type: 'audio', duration: 'Infinity' }] }), '');
    };
    await assert.rejects(
      () => probeAudioDurationSeconds(wavBuffer, { mimeType: 'audio/wav', ffprobePath: '/mock/ffprobe', ffmpegPath: null, execFileFn: mockExec }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_DURATION'
    );
  });

  await runTest('7. Corrupt media rejected with INVALID_OR_CORRUPT_MEDIA', async () => {
    const corrupt = Buffer.from('not-real-audio-bytes-corrupt-header');
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      const err: any = new Error('Invalid data found when processing input');
      err.code = 1;
      cb(err, '', 'Invalid data found');
    };
    await assert.rejects(
      () => probeAudioDurationSeconds(corrupt, { mimeType: 'audio/wav', ffprobePath: '/mock/ffprobe', execFileFn: mockExec }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_OR_CORRUPT_MEDIA'
    );
  });

  await runTest('8. Truncated media rejected when real FFmpeg decode fails', async () => {
    const truncated = webmBuffer.subarray(0, Math.min(32, webmBuffer.length));
    const hybridExec: ProbeExecFileFn = (file, args, opts, cb) => {
      if (file === '/mock/ffprobe') {
        return cb(null, JSON.stringify({ format: { format_name: 'webm', duration: 'N/A' }, streams: [{ codec_type: 'audio' }] }), '');
      }
      execFile(file, args, opts, cb);
    };
    await assert.rejects(
      () => probeAudioDurationSeconds(truncated, { mimeType: 'audio/webm', ffprobePath: '/mock/ffprobe', ffmpegPath, execFileFn: hybridExec }),
      (err: any) => err instanceof AudioDurationProbeError && (err.code === 'INVALID_OR_CORRUPT_MEDIA' || err.code === 'INVALID_DURATION')
    );
  });

  await runTest('9. Unsupported MIME rejected with UNSUPPORTED_AUDIO_FORMAT', async () => {
    await assert.rejects(
      () => probeAudioDurationSeconds(wavBuffer, { mimeType: 'application/pdf', fileName: 'doc.pdf', ffprobePath: '/mock/ffprobe' }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'UNSUPPORTED_AUDIO_FORMAT'
    );
  });

  await runTest('10. Missing FFprobe fails closed with FFPROBE_UNAVAILABLE', async () => {
    await assert.rejects(
      () => probeAudioDurationSeconds(wavBuffer, { mimeType: 'audio/wav', ffprobePath: null }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'FFPROBE_UNAVAILABLE'
    );
  });

  await runTest('11. Probe timeout fails with retryable PROBE_TIMEOUT', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      const err: any = new Error('Process timed out');
      err.killed = true;
      err.signal = 'SIGTERM';
      cb(err, '', '');
    };
    await assert.rejects(
      () => probeAudioDurationSeconds(wavBuffer, { mimeType: 'audio/wav', ffprobePath: '/mock/ffprobe', timeoutMs: 50, execFileFn: mockExec }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'PROBE_TIMEOUT' && err.isRetryable === true
    );
  });

  await runTest('12. Empty buffer rejected with EMPTY_AUDIO_BUFFER', async () => {
    await assert.rejects(
      () => probeAudioDurationSeconds(Buffer.alloc(0), { mimeType: 'audio/wav', ffprobePath: '/mock/ffprobe' }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'EMPTY_AUDIO_BUFFER'
    );
  });

  await runTest('12.5. Zoom video/mp4 with audio stream succeeds when allowVideoMp4=true', async () => {
    const mp4AudioBuffer = generateRealAudioBuffer(ffmpegPath, '.mp4', [
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.2',
      '-c:a', 'aac', '-b:a', '64k',
    ]);
    const mockExec: ProbeExecFileFn = (_file, args, _opts, cb) => {
      assert.ok(args[args.length - 1].endsWith('.mp4'), 'temp file should use .mp4 extension');
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '2.200000' },
          streams: [
            { codec_type: 'video', duration: '2.200000' },
            { codec_type: 'audio', duration: '2.200000' },
          ],
        }),
        ''
      );
    };
    const res = await probeAudioDurationSeconds(mp4AudioBuffer, {
      mimeType: 'video/mp4',
      fileName: 'zoom_recording.mp4',
      allowVideoMp4: true,
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.strictEqual(res.durationSeconds, 2.2);
    assert.strictEqual(res.probeMethod, 'ffprobe');
  });

  await runTest('12.6. video/mp4 rejected for non-Zoom callers (allowVideoMp4 omitted/false)', async () => {
    await assert.rejects(
      () =>
        probeAudioDurationSeconds(Buffer.from('mp4-bytes'), {
          mimeType: 'video/mp4',
          fileName: 'manual.mp4',
          ffprobePath: '/mock/ffprobe',
        }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'UNSUPPORTED_AUDIO_FORMAT'
    );
  });

  await runTest('12.7. Arbitrary video MIME types (video/webm, video/quicktime) rejected even with allowVideoMp4=true', async () => {
    for (const mime of ['video/webm', 'video/quicktime']) {
      await assert.rejects(
        () =>
          probeAudioDurationSeconds(Buffer.from('video-bytes'), {
            mimeType: mime,
            allowVideoMp4: true,
            ffprobePath: '/mock/ffprobe',
          }),
        (err: any) => err instanceof AudioDurationProbeError && err.code === 'UNSUPPORTED_AUDIO_FORMAT'
      );
    }
  });

  await runTest('12.8. Video-only MP4 (no audio stream) rejected with INVALID_OR_CORRUPT_MEDIA', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.000000' },
          streams: [{ codec_type: 'video', duration: '10.000000' }],
        }),
        ''
      );
    };
    await assert.rejects(
      () =>
        probeAudioDurationSeconds(Buffer.from('video-only-mp4'), {
          mimeType: 'video/mp4',
          fileName: 'silent.mp4',
          allowVideoMp4: true,
          ffprobePath: '/mock/ffprobe',
          ffmpegPath: null,
          execFileFn: mockExec,
        }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_OR_CORRUPT_MEDIA'
    );
  });

  await runTest('12.9. Malformed MP4 rejected with INVALID_OR_CORRUPT_MEDIA', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      const err: any = new Error('moov atom not found');
      err.code = 1;
      cb(err, '', 'moov atom not found');
    };
    await assert.rejects(
      () =>
        probeAudioDurationSeconds(Buffer.from('corrupt-mp4'), {
          mimeType: 'video/mp4',
          fileName: 'corrupt.mp4',
          allowVideoMp4: true,
          ffprobePath: '/mock/ffprobe',
          execFileFn: mockExec,
        }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_OR_CORRUPT_MEDIA'
    );
  });

  await runTest('12.10. MP4 with missing, zero, negative, or NaN duration rejected with INVALID_DURATION', async () => {
    for (const badDuration of ['N/A', '0', '-5.25', 'NaN']) {
      const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            format: { format_name: 'mp4', duration: badDuration },
            streams: [{ codec_type: 'audio', duration: badDuration }],
          }),
          ''
        );
      };
      await assert.rejects(
        () =>
          probeAudioDurationSeconds(Buffer.from('bad-dur-mp4'), {
            mimeType: 'video/mp4',
            fileName: 'bad.mp4',
            allowVideoMp4: true,
            ffprobePath: '/mock/ffprobe',
            ffmpegPath: null,
            execFileFn: mockExec,
          }),
        (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_DURATION'
      );
    }
  });

  await runTest('12.11. Zoom import service passes allowVideoMp4=true to authoritative prober for metering', async () => {
    const zoomSource = fs.readFileSync(path.resolve('lib/zoomRecordingImportService.ts'), 'utf8');
    assert.ok(
      zoomSource.includes('prober(buffer, { mimeType, fileName, allowVideoMp4: true })'),
      'zoomRecordingImportService must pass allowVideoMp4: true to probeAudioDurationSeconds'
    );
    assert.ok(
      zoomSource.includes('audioDurationSeconds: probeRes.durationSeconds'),
      'zoomRecordingImportService must pass authoritative probeRes.durationSeconds to executeMeteredTranscription'
    );
  });

  await runTest('12.12. Mixed MP4: container duration 10s, audio stream 7s returns 7s', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.000000' },
          streams: [
            { codec_type: 'video', duration: '10.000000' },
            { codec_type: 'audio', duration: '7.000000' },
          ],
        }),
        ''
      );
    };
    const res = await probeAudioDurationSeconds(Buffer.from('mixed-mp4-1'), {
      mimeType: 'video/mp4',
      fileName: 'zoom_mixed.mp4',
      allowVideoMp4: true,
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.strictEqual(res.durationSeconds, 7);
  });

  await runTest('12.13. Mixed MP4: video duration 15s longer than audio 7s -> audio duration wins', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mp4', duration: '15.000000' },
          streams: [
            { codec_type: 'video', duration: '15.000000' },
            { codec_type: 'audio', duration: '7.000000' },
          ],
        }),
        ''
      );
    };
    const res = await probeAudioDurationSeconds(Buffer.from('mixed-mp4-2'), {
      mimeType: 'video/mp4',
      fileName: 'zoom_longer_video.mp4',
      allowVideoMp4: true,
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.strictEqual(res.durationSeconds, 7);
  });

  await runTest('12.14. Mixed MP4: missing audio duration with container duration present fails closed with INVALID_DURATION', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mp4', duration: '10.000000' },
          streams: [
            { codec_type: 'video', duration: '10.000000' },
            { codec_type: 'audio', duration: 'N/A' },
          ],
        }),
        ''
      );
    };
    await assert.rejects(
      () =>
        probeAudioDurationSeconds(Buffer.from('mixed-mp4-missing-audio-dur'), {
          mimeType: 'video/mp4',
          fileName: 'zoom_missing_audio_dur.mp4',
          allowVideoMp4: true,
          ffprobePath: '/mock/ffprobe',
          ffmpegPath,
          execFileFn: mockExec,
        }),
      (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_DURATION'
    );
  });

  await runTest('12.15. Mixed MP4: derives audio duration from duration_ts and time_base when stream.duration is N/A', async () => {
    const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          format: { format_name: 'mp4', duration: '10.000000' },
          streams: [
            { codec_type: 'video', duration: '10.000000' },
            { codec_type: 'audio', duration: 'N/A', duration_ts: 336000, time_base: '1/48000' },
          ],
        }),
        ''
      );
    };
    const res = await probeAudioDurationSeconds(Buffer.from('mixed-mp4-ts'), {
      mimeType: 'video/mp4',
      fileName: 'zoom_ts.mp4',
      allowVideoMp4: true,
      ffprobePath: '/mock/ffprobe',
      execFileFn: mockExec,
    });
    assert.strictEqual(res.durationSeconds, 7);
  });

  await runTest('12.16. Mixed MP4: invalid duration_ts or time_base rejected with INVALID_DURATION', async () => {
    const badTimings = [
      { duration_ts: -100, time_base: '1/48000' },
      { duration_ts: 0, time_base: '1/48000' },
      { duration_ts: 336000, time_base: '1/0' },
      { duration_ts: 336000, time_base: '0/48000' },
      { duration_ts: 336000, time_base: 'invalid' },
    ];
    for (const timing of badTimings) {
      const mockExec: ProbeExecFileFn = (_file, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            format: { format_name: 'mp4', duration: '10.000000' },
            streams: [
              { codec_type: 'video', duration: '10.000000' },
              { codec_type: 'audio', duration: 'N/A', ...timing },
            ],
          }),
          ''
        );
      };
      await assert.rejects(
        () =>
          probeAudioDurationSeconds(Buffer.from('mixed-mp4-bad-ts'), {
            mimeType: 'video/mp4',
            fileName: 'zoom_bad_ts.mp4',
            allowVideoMp4: true,
            ffprobePath: '/mock/ffprobe',
            ffmpegPath,
            execFileFn: mockExec,
          }),
        (err: any) => err instanceof AudioDurationProbeError && err.code === 'INVALID_DURATION'
      );
    }
  });

  await runTest('13. Temporary probe files are always cleaned up on success and failure', async () => {
    const remaining = listProbeTempFiles().length;
    assert.strictEqual(remaining, initialTempCount, `Expected ${initialTempCount} temp files, found ${remaining}`);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in test_audio_duration_probing:', err);
  process.exit(1);
});
