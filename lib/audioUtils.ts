import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

let activeResolution: MediaExecutablesResolution = resolveMediaExecutables();

export interface FfmpegAvailability {
  available: boolean;
  path?: string;
  error?: string;
  hasProbe: boolean;
  probePath?: string;
  probeError?: string;
}

export interface ExecutableValidationOptions {
  platform?: NodeJS.Platform;
  fsStat?: (p: string) => { isFile: () => boolean };
  fsAccess?: (p: string, mode: number) => void;
}

export interface ResolveMediaExecutablesOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  fsStat?: (p: string) => { isFile: () => boolean };
  fsAccess?: (p: string, mode: number) => void;
  fsExists?: (p: string) => boolean;
  ffmpegStaticPath?: string | null;
}

export interface MediaExecutablesResolution {
  ffmpegPath: string | null;
  ffmpegError: string | null;
  ffprobePath: string | null;
  ffprobeError: string | null;
}

/**
 * Validates that candidatePath exists, is a regular file, and has executable permissions (on POSIX).
 * - Handles filesystem exceptions gracefully without crashing.
 * - On Windows, does not assert POSIX executable permission bits.
 * - Rejects directories, non-regular files, and missing paths.
 */
export function validateExecutablePath(
  candidatePath: string,
  options: ExecutableValidationOptions = {}
): { valid: boolean; error?: string } {
  const platform = options.platform ?? process.platform;
  const statFn = options.fsStat ?? fs.statSync;
  const accessFn = options.fsAccess ?? fs.accessSync;

  try {
    const stat = statFn(candidatePath);
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) {
      return {
        valid: false,
        error: `Path "${candidatePath}" is not a regular file.`
      };
    }

    // On POSIX platforms, verify executable permission bit (X_OK)
    if (platform !== 'win32') {
      try {
        accessFn(candidatePath, fs.constants.X_OK);
      } catch (accessErr: any) {
        return {
          valid: false,
          error: `File "${candidatePath}" lacks executable permissions (X_OK).`
        };
      }
    }

    return { valid: true };
  } catch (err: any) {
    return {
      valid: false,
      error: `Cannot access executable at "${candidatePath}": ${err?.message || err}`
    };
  }
}

/**
 * Pure executable path resolution with deterministic precedence:
 *
 * FFmpeg:
 * 1. Explicit FFMPEG_PATH, if configured and valid regular file/executable.
 * 2. /usr/bin/ffmpeg, if present and valid.
 * 3. Existing ffmpeg-static binary, if present and valid.
 * 4. Otherwise report unavailable.
 *
 * FFprobe:
 * 1. Explicit FFPROBE_PATH, if configured and valid regular file/executable.
 * 2. /usr/bin/ffprobe, if present and valid.
 * 3. Otherwise report unavailable (probing disabled).
 *
 * Note: If an explicit path is configured but invalid, reports a configuration error
 * without silently falling through to another executable. Empty or whitespace-only
 * environment variables are treated as unset.
 */
export function resolveMediaExecutables(
  options: ResolveMediaExecutablesOptions = {}
): MediaExecutablesResolution {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const staticPath = options.ffmpegStaticPath !== undefined
    ? options.ffmpegStaticPath
    : (typeof ffmpegStatic === 'string' ? ffmpegStatic : null);

  const checkExecutable = (p: string): { valid: boolean; error?: string } => {
    if (options.fsStat || options.fsAccess || options.platform) {
      return validateExecutablePath(p, {
        platform,
        fsStat: options.fsStat,
        fsAccess: options.fsAccess
      });
    }
    if (options.fsExists) {
      if (!options.fsExists(p)) {
        return { valid: false, error: `File not found at "${p}".` };
      }
      return { valid: true };
    }
    return validateExecutablePath(p, { platform });
  };

  let ffmpegPath: string | null = null;
  let ffmpegError: string | null = null;

  // FFmpeg Precedence
  // 1. Explicit FFMPEG_PATH (trimmed; empty or whitespace-only treated as unset)
  const rawFfmpeg = env.FFMPEG_PATH;
  const explicitFfmpeg = rawFfmpeg !== undefined && rawFfmpeg !== null ? rawFfmpeg.trim() : "";

  if (explicitFfmpeg.length > 0) {
    const check = checkExecutable(explicitFfmpeg);
    if (check.valid) {
      ffmpegPath = explicitFfmpeg;
    } else {
      ffmpegError = `Configured FFMPEG_PATH is invalid: ${check.error || `executable not found at "${explicitFfmpeg}".`}`;
    }
  } else {
    // 2. /usr/bin/ffmpeg, if present and valid
    const systemCheck = checkExecutable('/usr/bin/ffmpeg');
    if (systemCheck.valid) {
      ffmpegPath = '/usr/bin/ffmpeg';
    } else if (staticPath) {
      // 3. Existing ffmpeg-static binary, if present and valid
      const staticCheck = checkExecutable(staticPath);
      if (staticCheck.valid) {
        ffmpegPath = staticPath;
      } else {
        ffmpegError = 'FFmpeg executable is not available in the current environment.';
      }
    } else {
      // 4. Otherwise report unavailable
      ffmpegError = 'FFmpeg executable is not available in the current environment.';
    }
  }

  let ffprobePath: string | null = null;
  let ffprobeError: string | null = null;

  // FFprobe Precedence
  // 1. Explicit FFPROBE_PATH (trimmed; empty or whitespace-only treated as unset)
  const rawFfprobe = env.FFPROBE_PATH;
  const explicitFfprobe = rawFfprobe !== undefined && rawFfprobe !== null ? rawFfprobe.trim() : "";

  if (explicitFfprobe.length > 0) {
    const check = checkExecutable(explicitFfprobe);
    if (check.valid) {
      ffprobePath = explicitFfprobe;
    } else {
      ffprobeError = `Configured FFPROBE_PATH is invalid: ${check.error || `executable not found at "${explicitFfprobe}".`}`;
    }
  } else {
    // 2. /usr/bin/ffprobe, if present and valid
    const systemCheck = checkExecutable('/usr/bin/ffprobe');
    if (systemCheck.valid) {
      ffprobePath = '/usr/bin/ffprobe';
    } else {
      // 3. Otherwise report unavailable (probing disabled, optional)
      ffprobeError = 'FFprobe executable is not available in the current environment (probing disabled).';
    }
  }

  return {
    ffmpegPath,
    ffmpegError,
    ffprobePath,
    ffprobeError,
  };
}

/**
 * Configures fluent-ffmpeg paths based on resolved executables.
 * Does not require FFprobe for general startup or health checks.
 */
export function configureFfmpegRuntime(
  resolution: MediaExecutablesResolution = resolveMediaExecutables()
): FfmpegAvailability {
  activeResolution = resolution;

  if (resolution.ffmpegPath) {
    try {
      ffmpeg.setFfmpegPath(resolution.ffmpegPath);
      console.log(`[AudioUtils] FFmpeg initialized with binary at: ${resolution.ffmpegPath}`);
    } catch (err: any) {
      console.error(`[AudioUtils] Error configuring FFmpeg path: ${err?.message || err}`);
    }
  } else {
    console.warn(`[AudioUtils] FFmpeg unavailable: ${resolution.ffmpegError}`);
  }

  if (resolution.ffprobePath) {
    try {
      ffmpeg.setFfprobePath(resolution.ffprobePath);
      console.log(`[AudioUtils] FFprobe initialized with binary at: ${resolution.ffprobePath}`);
    } catch (err: any) {
      console.error(`[AudioUtils] Error configuring FFprobe path: ${err?.message || err}`);
    }
  }

  return {
    available: Boolean(resolution.ffmpegPath),
    path: resolution.ffmpegPath || undefined,
    error: resolution.ffmpegError || undefined,
    hasProbe: Boolean(resolution.ffprobePath),
    probePath: resolution.ffprobePath || undefined,
    probeError: resolution.ffprobeError || undefined,
  };
}

// Initial configuration on module load
try {
  configureFfmpegRuntime(activeResolution);
} catch (err: any) {
  console.error('[AudioUtils] Unexpected error initializing media executables:', err?.message || err);
}

/**
 * Checks if the FFmpeg runtime is available and ready for conversion tasks.
 */
export function isFfmpegAvailable(): FfmpegAvailability {
  return {
    available: Boolean(activeResolution.ffmpegPath),
    path: activeResolution.ffmpegPath || undefined,
    error: activeResolution.ffmpegError || undefined,
    hasProbe: Boolean(activeResolution.ffprobePath),
    probePath: activeResolution.ffprobePath || undefined,
    probeError: activeResolution.ffprobeError || undefined,
  };
}

export interface NormalizedAudioMime {
  containerMime: string;
  codec?: string;
  extension: string;
  isGeminiDirectSupported: boolean;
  isConversionRecommended: boolean;
}

/**
 * Robust MIME normalization function.
 * Splits container from codec parameters (e.g. 'audio/webm;codecs=opus' -> container: 'audio/webm', codec: 'opus').
 * Infers from fileName if raw MIME is missing or generic.
 */
export function normalizeAudioMimeType(rawMime?: string, fileName?: string): NormalizedAudioMime {
  let cleanMime = (rawMime || '').trim().toLowerCase();
  let codec: string | undefined = undefined;

  // Extract codec parameters if present (e.g., audio/webm; codecs="opus" or audio/webm;codecs=opus)
  if (cleanMime.includes(';')) {
    const parts = cleanMime.split(';');
    cleanMime = parts[0].trim();
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i].trim();
      if (part.startsWith('codecs=') || part.startsWith('codec=')) {
        codec = part.replace(/^codecs?=["']?/, '').replace(/["']?$/, '').toLowerCase();
      }
    }
  }

  // If MIME is missing or generic octet-stream, infer from file extension
  if (!cleanMime || cleanMime === 'application/octet-stream' || cleanMime === 'audio/unknown') {
    if (fileName) {
      const ext = path.extname(fileName).toLowerCase();
      if (ext === '.opus') cleanMime = 'audio/opus';
      else if (ext === '.ogg' || ext === '.oga') cleanMime = 'audio/ogg';
      else if (ext === '.webm') cleanMime = 'audio/webm';
      else if (ext === '.mp3') cleanMime = 'audio/mpeg';
      else if (ext === '.wav') cleanMime = 'audio/wav';
      else if (ext === '.m4a') cleanMime = 'audio/mp4';
      else if (ext === '.mp4') cleanMime = 'audio/mp4';
      else if (ext === '.aac') cleanMime = 'audio/aac';
      else if (ext === '.flac') cleanMime = 'audio/flac';
    }
  }

  // Map to container MIME, safe file extension, and Gemini compatibility
  switch (cleanMime) {
    case 'audio/webm':
      return {
        containerMime: 'audio/webm',
        codec: codec || 'opus',
        extension: '.webm',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/ogg':
    case 'audio/oga':
    case 'application/ogg':
      return {
        containerMime: 'audio/ogg',
        codec: codec || (cleanMime.includes('opus') ? 'opus' : undefined),
        extension: '.ogg',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/opus':
      return {
        containerMime: 'audio/opus',
        codec: 'opus',
        extension: '.opus',
        // Raw Opus stream or custom container is best converted to WAV for standard Gemini intake
        isGeminiDirectSupported: false,
        isConversionRecommended: true
      };
    case 'audio/mp3':
    case 'audio/mpeg':
    case 'audio/mpg':
      return {
        containerMime: 'audio/mpeg',
        extension: '.mp3',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return {
        containerMime: 'audio/wav',
        extension: '.wav',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/aac':
    case 'audio/x-aac':
      return {
        containerMime: 'audio/aac',
        extension: '.aac',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return {
        containerMime: 'audio/mp4',
        extension: '.m4a',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    case 'audio/flac':
    case 'audio/x-flac':
      return {
        containerMime: 'audio/flac',
        extension: '.flac',
        isGeminiDirectSupported: true,
        isConversionRecommended: false
      };
    default:
      // Fallback: If unknown, recommend conversion to standard WAV
      return {
        containerMime: cleanMime || 'audio/wav',
        codec,
        extension: fileName ? (path.extname(fileName).toLowerCase() || '.audio') : '.audio',
        isGeminiDirectSupported: false,
        isConversionRecommended: true
      };
  }
}

/**
 * Converts any supported audio file to standard 16kHz mono WAV format using FFmpeg.
 * @param inputPath Path to the input audio file.
 * @param outputPath Path to the output WAV file.
 * @param options Audio configuration options (sampleRate, channels).
 * @returns A promise that resolves to the output path.
 */
export const convertAudioToWav = (
  inputPath: string, 
  outputPath: string, 
  options: { sampleRate?: number; channels?: number } = {}
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const ffmpegStatus = isFfmpegAvailable();
    if (!ffmpegStatus.available) {
      return reject(new Error("Audio conversion is unavailable because the FFmpeg runtime is not available."));
    }

    const sampleRate = options.sampleRate || 16000;
    const channels = options.channels || 1;

    ffmpeg(inputPath)
      .toFormat('wav')
      .audioCodec('pcm_s16le')
      .audioFrequency(sampleRate)
      .audioChannels(channels)
      .on('start', (commandLine) => {
        console.log(`[AudioUtils] Spawned FFmpeg conversion command: ${commandLine}`);
      })
      .on('error', (err: any, stdout?: string, stderr?: string) => {
        console.error(`[AudioUtils] FFmpeg conversion failed: ${err.message}`);
        if (stderr) {
          console.error(`[AudioUtils] FFmpeg stderr summary: ${stderr.slice(-300).trim()}`);
        }
        reject(err);
      })
      .on('end', () => {
        console.log(`[AudioUtils] Conversion finished successfully -> ${outputPath}`);
        resolve(outputPath);
      })
      .save(outputPath);
  });
};

/**
 * Backward compatibility alias for convertAudioToWav.
 */
export const convertOpusToWav = (inputPath: string, outputPath: string): Promise<string> => {
  return convertAudioToWav(inputPath, outputPath);
};

export type AudioDurationProbeErrorCode =
  | 'EMPTY_AUDIO_BUFFER'
  | 'AUDIO_TOO_LARGE'
  | 'UNSUPPORTED_AUDIO_FORMAT'
  | 'FFPROBE_UNAVAILABLE'
  | 'PROBE_TIMEOUT'
  | 'INVALID_OR_CORRUPT_MEDIA'
  | 'INVALID_DURATION';

export class AudioDurationProbeError extends Error {
  readonly code: AudioDurationProbeErrorCode;
  readonly isRetryable: boolean;

  constructor(code: AudioDurationProbeErrorCode, message: string, isRetryable = false) {
    super(message);
    this.name = 'AudioDurationProbeError';
    this.code = code;
    this.isRetryable = isRetryable;
  }
}

export type ProbeExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
  callback: (error: any, stdout: string, stderr: string) => void
) => void;

export interface ProbeAudioDurationOptions {
  mimeType?: string;
  fileName?: string;
  allowVideoMp4?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  ffprobePath?: string | null;
  ffmpegPath?: string | null;
  execFileFn?: ProbeExecFileFn;
}

export interface ProbeAudioDurationResult {
  durationSeconds: number;
  formatName?: string;
  probeMethod: 'ffprobe' | 'ffmpeg_decode_fallback';
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_MAX_BYTES = 100 * 1024 * 1024;
const PROBE_SUPPORTED_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.webm',
  '.ogg',
  '.oga',
  '.opus',
  '.aac',
  '.m4a',
  '.mp4',
  '.flac',
]);

function parsePositiveDuration(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toUpperCase() === 'N/A') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseStreamDurationFromTiming(stream: any): number | null {
  if (!stream || typeof stream !== 'object') return null;
  const durationTs = parsePositiveDuration(stream.duration_ts);
  if (durationTs === null) return null;
  if (typeof stream.time_base !== 'string') return null;
  const match = stream.time_base.trim().match(/^(\d+)\/(\d+)$/);
  if (!match) return null;
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
  const seconds = (durationTs * num) / den;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function parseFfmpegDecodedDurationSeconds(stderr: string): number | null {
  if (!stderr || typeof stderr !== 'string') return null;
  const matches = [...stderr.matchAll(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const hours = Number(last[1]);
  const minutes = Number(last[2]);
  const seconds = Number(last[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : null;
}

function runExecFileAsync(
  execFn: ProbeExecFileFn,
  binaryPath: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFn(
      binaryPath,
      args,
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          (error as any)._stderr = stderr;
          return reject(error);
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function isTimeoutExecError(err: any): boolean {
  return Boolean(
    err &&
    (err.killed === true ||
      err.signal === 'SIGTERM' ||
      err.signal === 'SIGKILL' ||
      err.code === 'ETIMEDOUT')
  );
}

/**
 * Extracts authoritative media-container audio duration in seconds using FFprobe
 * (with bounded FFmpeg decode fallback only for valid headerless streams like WebM/Opus).
 *
 * Fails closed when FFprobe is unavailable, media is corrupt/truncated, or duration is not > 0.
 */
export async function probeAudioDurationSeconds(
  buffer: Buffer,
  options: ProbeAudioDurationOptions = {}
): Promise<ProbeAudioDurationResult> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AudioDurationProbeError(
      'EMPTY_AUDIO_BUFFER',
      'Audio buffer is required and must not be empty.'
    );
  }

  const maxBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_PROBE_MAX_BYTES;
  if (buffer.length > maxBytes) {
    throw new AudioDurationProbeError(
      'AUDIO_TOO_LARGE',
      `Audio payload size (${buffer.length} bytes) exceeds maximum supported probe limit.`
    );
  }

  const rawMime = (options.mimeType || '').split(';')[0].trim().toLowerCase();
  const isAllowedZoomMp4 = rawMime === 'video/mp4' && options.allowVideoMp4 === true;
  if (
    rawMime &&
    !isAllowedZoomMp4 &&
    rawMime !== 'application/octet-stream' &&
    rawMime !== 'application/ogg' &&
    rawMime !== 'audio/unknown' &&
    !rawMime.startsWith('audio/')
  ) {
    throw new AudioDurationProbeError(
      'UNSUPPORTED_AUDIO_FORMAT',
      `Unsupported media MIME type for audio duration probing: ${rawMime}.`
    );
  }

  const normalized = normalizeAudioMimeType(
    isAllowedZoomMp4 ? 'audio/mp4' : options.mimeType,
    options.fileName
  );
  const probeExtension = isAllowedZoomMp4 ? '.mp4' : normalized.extension;
  if (!PROBE_SUPPORTED_EXTENSIONS.has(probeExtension)) {
    throw new AudioDurationProbeError(
      'UNSUPPORTED_AUDIO_FORMAT',
      `Unsupported audio format for duration probing (${normalized.containerMime || 'unknown'}).`
    );
  }

  const ffprobePath =
    options.ffprobePath !== undefined ? options.ffprobePath : activeResolution.ffprobePath;
  if (!ffprobePath) {
    throw new AudioDurationProbeError(
      'FFPROBE_UNAVAILABLE',
      'Authoritative audio duration probing is unavailable because FFprobe is not configured.'
    );
  }

  const ffmpegPath =
    options.ffmpegPath !== undefined ? options.ffmpegPath : activeResolution.ffmpegPath;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;
  const execFn: ProbeExecFileFn =
    options.execFileFn ?? ((file, args, opts, cb) => execFile(file, args, opts, cb));

  const tempFilePath = path.join(
    os.tmpdir(),
    `echonote-probe-${crypto.randomUUID()}${probeExtension}`
  );

  try {
    await fs.promises.writeFile(tempFilePath, buffer, { mode: 0o600 });

    let probeStdout = '';
    try {
      const res = await runExecFileAsync(
        execFn,
        ffprobePath,
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration,format_name:stream=duration,duration_ts,time_base,codec_type',
          '-of',
          'json',
          tempFilePath,
        ],
        timeoutMs
      );
      probeStdout = res.stdout;
    } catch (probeErr: any) {
      if (isTimeoutExecError(probeErr)) {
        throw new AudioDurationProbeError(
          'PROBE_TIMEOUT',
          `Audio duration probing timed out after ${timeoutMs}ms.`,
          true
        );
      }
      throw new AudioDurationProbeError(
        'INVALID_OR_CORRUPT_MEDIA',
        'Audio file could not be parsed as valid media.'
      );
    }

    let parsed: any;
    try {
      parsed = JSON.parse(probeStdout);
    } catch {
      throw new AudioDurationProbeError(
        'INVALID_OR_CORRUPT_MEDIA',
        'Media probe returned unreadable metadata.'
      );
    }

    const formatName =
      typeof parsed?.format?.format_name === 'string' ? parsed.format.format_name : undefined;
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const audioStream = streams.find((s: any) => s?.codec_type === 'audio');
    if (!audioStream) {
      throw new AudioDurationProbeError(
        'INVALID_OR_CORRUPT_MEDIA',
        'Media container does not contain a valid audio stream.'
      );
    }

    const hasVideoStream = streams.some((s: any) => s?.codec_type === 'video');
    const audioStreamDuration =
      parsePositiveDuration(audioStream?.duration) ??
      parseStreamDurationFromTiming(audioStream);

    // For mixed audio/video containers, never fall back to overall container duration,
    // which may reflect a longer video track. Audio-only containers may fall back to format.duration.
    const directDuration = hasVideoStream
      ? audioStreamDuration
      : audioStreamDuration ?? parsePositiveDuration(parsed?.format?.duration);

    if (directDuration !== null) {
      return {
        durationSeconds: directDuration,
        formatName,
        probeMethod: 'ffprobe',
      };
    }

    if (hasVideoStream) {
      throw new AudioDurationProbeError(
        'INVALID_DURATION',
        'Mixed audio/video media does not contain an authoritative positive audio stream duration.'
      );
    }

    // Headerless WebM/Opus/Ogg streams may omit container duration in ffprobe;
    // attempt bounded FFmpeg decode-to-null measurement if FFmpeg is available.
    if (ffmpegPath) {
      try {
        const ffmpegRes = await runExecFileAsync(
          execFn,
          ffmpegPath,
          ['-v', 'info', '-nostdin', '-i', tempFilePath, '-f', 'null', '-'],
          timeoutMs
        );
        const decodedDuration = parseFfmpegDecodedDurationSeconds(ffmpegRes.stderr);
        if (decodedDuration !== null) {
          return {
            durationSeconds: decodedDuration,
            formatName,
            probeMethod: 'ffmpeg_decode_fallback',
          };
        }
      } catch (ffmpegErr: any) {
        if (isTimeoutExecError(ffmpegErr)) {
          throw new AudioDurationProbeError(
            'PROBE_TIMEOUT',
            `Audio duration decode fallback timed out after ${timeoutMs}ms.`,
            true
          );
        }
        throw new AudioDurationProbeError(
          'INVALID_OR_CORRUPT_MEDIA',
          'Audio stream is corrupt or truncated and could not be decoded.'
        );
      }
    }

    throw new AudioDurationProbeError(
      'INVALID_DURATION',
      'Audio media does not contain a valid positive duration.'
    );
  } finally {
    await fs.promises.unlink(tempFilePath).catch(() => {});
  }
}
