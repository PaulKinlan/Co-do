/**
 * WebCodecs / mediabunny fast path for the FFmpeg tool.
 *
 * Many common FFmpeg requests (trim, remux, simple transcode, resize, frame
 * rate change) can be served by the browser's hardware-accelerated WebCodecs
 * API through the `mediabunny` library, without loading the ~31 MB FFmpeg
 * WASM core at all.
 *
 * This module is split into:
 *  - pure, unit-testable planning helpers (`parseTimecode`, `parseBitrate`,
 *    `planFastPath`, `detectWebCodecsSupport`, `selectMediaEngine`), and
 *  - `executeFastPath`, which dynamically imports mediabunny and runs the
 *    planned conversion.
 *
 * Anything the planner does not understand is reported as unsupported with a
 * human-readable reason, and the caller falls back to the FFmpeg WASM path.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Engine requested by the caller (tool `engine` parameter). */
export type MediaEngine = 'auto' | 'ffmpeg' | 'webcodecs';

/** Engine actually selected for an execution. */
export type SelectedMediaEngine = 'webcodecs' | 'ffmpeg';

/** Container families the fast path can read and write. */
export type FastPathContainer = 'mp4' | 'mov' | 'webm' | 'mkv';

/** mediabunny video codec identifiers the fast path can encode to. */
export type FastPathVideoCodec = 'avc' | 'hevc' | 'vp8' | 'vp9' | 'av1';

/** mediabunny audio codec identifiers the fast path can encode to. */
export type FastPathAudioCodec = 'aac' | 'opus';

/** mediabunny qualitative quality levels (mirrors `QualityLevel`). */
export type FastPathQualityLevel = 'very-low' | 'low' | 'medium' | 'high' | 'very-high';

export interface FastPathVideoPlan {
  /** Drop all video tracks (`-vn`). */
  discard: boolean;
  /** Stream copy requested (`-c copy` / `-c:v copy`). */
  copy: boolean;
  /** Target codec when transcoding was explicitly requested. */
  codec?: FastPathVideoCodec;
  /** Target bitrate in bits per second (`-b:v`). */
  bitrate?: number;
  /** Qualitative quality derived from `-crf`. */
  quality?: FastPathQualityLevel;
  /** Output width (`-vf scale=W:H`); undefined = derive from aspect ratio. */
  width?: number;
  /** Output height (`-vf scale=W:H`); undefined = derive from aspect ratio. */
  height?: number;
  /** Output frame rate (`-r`). */
  frameRate?: number;
}

export interface FastPathAudioPlan {
  /** Drop all audio tracks (`-an`). */
  discard: boolean;
  /** Stream copy requested (`-c copy` / `-c:a copy`). */
  copy: boolean;
  /** Target codec when transcoding was explicitly requested. */
  codec?: FastPathAudioCodec;
  /** Target bitrate in bits per second (`-b:a`). */
  bitrate?: number;
}

export interface FastPathPlan {
  inputContainer: FastPathContainer;
  outputContainer: FastPathContainer;
  /** Trim window in seconds, relative to the input. */
  trim?: { start?: number; end?: number };
  video: FastPathVideoPlan;
  audio: FastPathAudioPlan;
  /** Video decode/encode through WebCodecs is (likely) needed. */
  requiresVideoCodecs: boolean;
  /** Audio decode/encode through WebCodecs is (likely) needed. */
  requiresAudioCodecs: boolean;
  /**
   * True when the plan needs WebCodecs (any transcode / scale / fps change).
   * A pure stream-copy remux or trim can run on mediabunny alone.
   */
  requiresWebCodecs: boolean;
  /** Flags that were accepted but have no effect on the fast path. */
  ignoredFlags: string[];
}

export type FastPathPlanResult =
  | { supported: true; plan: FastPathPlan }
  | { supported: false; reason: string };

export interface PlanFastPathOptions {
  /** FFmpeg output arguments, already split (see `parseShellArgs`). */
  args: string[];
  inputFilename: string;
  outputFilename: string;
}

export interface WebCodecsSupport {
  videoEncoder: boolean;
  videoDecoder: boolean;
  audioEncoder: boolean;
  audioDecoder: boolean;
  /** VideoEncoder and VideoDecoder are both present. */
  video: boolean;
  /** AudioEncoder and AudioDecoder are both present. */
  audio: boolean;
  /** All four WebCodecs classes are present. */
  full: boolean;
}

export interface MediaEngineSelection {
  engine: SelectedMediaEngine;
  reason: string;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const CONTAINER_BY_EXTENSION: Record<string, FastPathContainer> = {
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mov',
  webm: 'webm',
  mkv: 'mkv',
};

const VIDEO_ENCODERS: Record<string, FastPathVideoCodec> = {
  libx264: 'avc',
  h264: 'avc',
  libx265: 'hevc',
  hevc: 'hevc',
  libvpx: 'vp8',
  vp8: 'vp8',
  'libvpx-vp9': 'vp9',
  vp9: 'vp9',
  'libaom-av1': 'av1',
  libsvtav1: 'av1',
  av1: 'av1',
};

const AUDIO_ENCODERS: Record<string, FastPathAudioCodec> = {
  aac: 'aac',
  libopus: 'opus',
  opus: 'opus',
};

/** Codecs each output container can carry (conservative subset). */
const CONTAINER_VIDEO_CODECS: Record<FastPathContainer, readonly FastPathVideoCodec[]> = {
  mp4: ['avc', 'hevc', 'vp9', 'av1'],
  mov: ['avc', 'hevc', 'vp9', 'av1'],
  webm: ['vp8', 'vp9', 'av1'],
  mkv: ['avc', 'hevc', 'vp8', 'vp9', 'av1'],
};

const CONTAINER_AUDIO_CODECS: Record<FastPathContainer, readonly FastPathAudioCodec[]> = {
  mp4: ['aac', 'opus'],
  mov: ['aac', 'opus'],
  webm: ['opus'],
  mkv: ['aac', 'opus'],
};

/** Flags that take no value and have no effect on the fast path. */
const IGNORED_BOOLEAN_FLAGS = new Set(['-y', '-hide_banner', '-nostdin', '-nostats', '-stats']);

/** Flags that take one value and have no effect on the fast path. */
const IGNORED_VALUE_FLAGS = new Set(['-loglevel', '-v', '-preset', '-tune']);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Parse an FFmpeg time duration into seconds.
 *
 * Accepts `SS[.ms]`, `MM:SS[.ms]`, `HH:MM:SS[.ms]` and the unit-suffixed
 * forms `12s`, `500ms`, `250us`. Returns `null` for anything invalid.
 */
export function parseTimecode(value: string): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;

  const unitMatch = /^(\d+(?:\.\d+)?|\.\d+)(s|ms|us)$/.exec(text);
  if (unitMatch) {
    const n = Number(unitMatch[1]);
    const unit = unitMatch[2];
    if (unit === 'ms') return n / 1000;
    if (unit === 'us') return n / 1_000_000;
    return n;
  }

  const parts = text.split(':');
  if (parts.length > 3) return null;

  const secondsPart = parts[parts.length - 1]!;
  if (!/^(\d+(?:\.\d*)?|\.\d+)$/.test(secondsPart)) return null;
  const seconds = Number(secondsPart);

  if (parts.length === 1) return seconds;

  // With minutes (and possibly hours), seconds must be < 60.
  if (seconds >= 60) return null;

  const intParts = parts.slice(0, -1);
  if (!intParts.every((p) => /^\d+$/.test(p))) return null;

  if (parts.length === 2) {
    const minutes = Number(intParts[0]);
    return minutes * 60 + seconds;
  }

  const hours = Number(intParts[0]);
  const minutes = Number(intParts[1]);
  if (minutes >= 60) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Parse an FFmpeg bitrate (`2M`, `128k`, `800000`, `2.5M`) into bits/second.
 * Uses decimal (SI) multipliers like FFmpeg. Returns `null` when invalid.
 */
export function parseBitrate(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([kKmMgG]?)$/.exec(value.trim());
  if (!match) return null;
  const n = Number(match[1]);
  const suffix = match[2]!.toLowerCase();
  const multiplier = suffix === 'k' ? 1e3 : suffix === 'm' ? 1e6 : suffix === 'g' ? 1e9 : 1;
  const bps = Math.round(n * multiplier);
  return bps > 0 ? bps : null;
}

/** Parse an FFmpeg frame rate (`30`, `29.97`, `30000/1001`). */
export function parseFrameRate(value: string): number | null {
  const text = value.trim();
  const frac = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(text);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den === 0) return null;
    const fps = num / den;
    return fps > 0 ? fps : null;
  }
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const fps = Number(text);
  return fps > 0 ? fps : null;
}

/** Map an FFmpeg CRF value to a mediabunny qualitative quality level. */
export function crfToQuality(crf: number): FastPathQualityLevel {
  if (crf <= 18) return 'very-high';
  if (crf <= 23) return 'high';
  if (crf <= 28) return 'medium';
  if (crf <= 35) return 'low';
  return 'very-low';
}

/**
 * Parse a `-vf` value. Only a single `scale=W:H` (or `scale=w=W:h=H`) filter
 * is supported, where W/H are positive integers or -1/-2 (keep aspect ratio).
 */
export function parseScaleFilter(
  value: string
): { ok: true; width?: number; height?: number } | { ok: false; reason: string } {
  const text = value.trim();
  if (text.includes(',') || text.includes(';')) {
    return { ok: false, reason: `filter chain "${text}" is not supported (only a single scale=W:H)` };
  }
  const match = /^scale=(.+)$/.exec(text);
  if (!match) {
    return { ok: false, reason: `video filter "${text}" is not supported (only scale=W:H)` };
  }
  const params = match[1]!.split(':');
  if (params.length !== 2) {
    return { ok: false, reason: `scale filter "${text}" must be exactly scale=W:H` };
  }

  let wRaw = params[0]!;
  let hRaw = params[1]!;
  if (wRaw.startsWith('w=') || wRaw.startsWith('width=')) wRaw = wRaw.slice(wRaw.indexOf('=') + 1);
  if (hRaw.startsWith('h=') || hRaw.startsWith('height=')) hRaw = hRaw.slice(hRaw.indexOf('=') + 1);

  const parseDim = (raw: string): number | undefined | null => {
    if (raw === '-1' || raw === '-2') return undefined;
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n > 0 ? n : null;
  };

  const width = parseDim(wRaw);
  const height = parseDim(hRaw);
  if (width === null || height === null) {
    return { ok: false, reason: `scale filter "${text}" uses expressions; only integers and -1/-2 are supported` };
  }
  if (width === undefined && height === undefined) {
    return { ok: false, reason: `scale filter "${text}" must set at least one dimension` };
  }
  return { ok: true, width, height };
}

/** Return the fast-path container for a filename, or null if unsupported. */
export function containerForFilename(filename: string): FastPathContainer | null {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = filename.slice(dot + 1).toLowerCase();
  return CONTAINER_BY_EXTENSION[ext] ?? null;
}

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot < 0 ? '(none)' : filename.slice(dot + 1).toLowerCase();
}

/**
 * Decide whether an FFmpeg invocation can be served by the fast path, and if
 * so build a plan describing the conversion.
 */
export function planFastPath(options: PlanFastPathOptions): FastPathPlanResult {
  const { args, inputFilename, outputFilename } = options;
  const unsupported = (reason: string): FastPathPlanResult => ({ supported: false, reason });

  const inputContainer = containerForFilename(inputFilename);
  if (!inputContainer) {
    return unsupported(`input container ".${extensionOf(inputFilename)}" is not supported (mp4/m4v/mov/webm/mkv only)`);
  }
  const outputContainer = containerForFilename(outputFilename);
  if (!outputContainer) {
    return unsupported(`output container ".${extensionOf(outputFilename)}" is not supported (mp4/m4v/mov/webm/mkv only)`);
  }

  let start: number | undefined;
  let to: number | undefined;
  let duration: number | undefined;
  const video: FastPathVideoPlan = { discard: false, copy: false };
  const audio: FastPathAudioPlan = { discard: false, copy: false };
  const ignoredFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const needValue = (): string | null => {
      const v = args[i + 1];
      if (v === undefined) return null;
      i++;
      return v;
    };

    if (IGNORED_BOOLEAN_FLAGS.has(flag)) {
      ignoredFlags.push(flag);
      continue;
    }
    if (IGNORED_VALUE_FLAGS.has(flag)) {
      const v = needValue();
      if (v === null) return unsupported(`${flag} requires a value`);
      ignoredFlags.push(`${flag} ${v}`);
      continue;
    }

    switch (flag) {
      case '-ss':
      case '-to':
      case '-t': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        const seconds = parseTimecode(v);
        if (seconds === null) return unsupported(`invalid time "${v}" for ${flag}`);
        if (flag === '-ss') start = seconds;
        else if (flag === '-to') to = seconds;
        else duration = seconds;
        break;
      }

      case '-c':
      case '-codec': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        if (v !== 'copy') return unsupported(`${flag} ${v} is not supported (use -c:v / -c:a for transcoding)`);
        video.copy = true;
        audio.copy = true;
        break;
      }

      case '-c:v':
      case '-codec:v':
      case '-vcodec': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        if (v === 'copy') {
          video.copy = true;
          break;
        }
        const codec = VIDEO_ENCODERS[v];
        if (!codec) return unsupported(`video encoder "${v}" is not supported by the fast path`);
        video.codec = codec;
        break;
      }

      case '-c:a':
      case '-codec:a':
      case '-acodec': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        if (v === 'copy') {
          audio.copy = true;
          break;
        }
        const codec = AUDIO_ENCODERS[v];
        if (!codec) return unsupported(`audio encoder "${v}" is not supported by the fast path`);
        audio.codec = codec;
        break;
      }

      case '-an':
        audio.discard = true;
        break;

      case '-vn':
        video.discard = true;
        break;

      case '-b:v':
      case '-b:a': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        const bps = parseBitrate(v);
        if (bps === null) return unsupported(`invalid bitrate "${v}" for ${flag}`);
        if (flag === '-b:v') video.bitrate = bps;
        else audio.bitrate = bps;
        break;
      }

      case '-crf': {
        const v = needValue();
        if (v === null) return unsupported('-crf requires a value');
        if (!/^\d+(?:\.\d+)?$/.test(v)) return unsupported(`invalid -crf value "${v}"`);
        video.quality = crfToQuality(Number(v));
        break;
      }

      case '-r': {
        const v = needValue();
        if (v === null) return unsupported('-r requires a value');
        const fps = parseFrameRate(v);
        if (fps === null) return unsupported(`invalid frame rate "${v}" for -r`);
        video.frameRate = fps;
        break;
      }

      case '-vf':
      case '-filter:v': {
        const v = needValue();
        if (v === null) return unsupported(`${flag} requires a value`);
        const scale = parseScaleFilter(v);
        if (!scale.ok) return unsupported(scale.reason);
        video.width = scale.width;
        video.height = scale.height;
        break;
      }

      case '-movflags': {
        const v = needValue();
        if (v === null) return unsupported('-movflags requires a value');
        if (v !== '+faststart' && v !== 'faststart') {
          return unsupported(`-movflags ${v} is not supported (only +faststart)`);
        }
        ignoredFlags.push(`${flag} ${v}`);
        break;
      }

      default:
        return unsupported(`argument "${flag}" is not supported by the fast path`);
    }
  }

  // --- Consistency checks -------------------------------------------------

  if (video.discard && audio.discard) {
    return unsupported('-an and -vn together would produce an empty output');
  }

  if (video.copy && video.codec) {
    return unsupported('conflicting video options: both copy and an encoder were requested');
  }
  if (audio.copy && audio.codec) {
    return unsupported('conflicting audio options: both copy and an encoder were requested');
  }

  const videoTransformed = video.width !== undefined || video.height !== undefined || video.frameRate !== undefined;
  const videoEncodeTuned = video.bitrate !== undefined || video.quality !== undefined;
  if (video.copy && (videoTransformed || videoEncodeTuned)) {
    return unsupported('video stream copy cannot be combined with scaling, frame rate, bitrate or crf');
  }
  if (audio.copy && audio.bitrate !== undefined) {
    return unsupported('audio stream copy cannot be combined with -b:a');
  }

  if (!video.discard && video.codec && !CONTAINER_VIDEO_CODECS[outputContainer].includes(video.codec)) {
    return unsupported(`video codec "${video.codec}" cannot be written to a ${outputContainer} container`);
  }
  if (!audio.discard && audio.codec && !CONTAINER_AUDIO_CODECS[outputContainer].includes(audio.codec)) {
    return unsupported(`audio codec "${audio.codec}" cannot be written to a ${outputContainer} container`);
  }

  // Trim: -t takes precedence over -to (FFmpeg semantics).
  let trim: FastPathPlan['trim'];
  if (start !== undefined || to !== undefined || duration !== undefined) {
    const s = start ?? 0;
    let end: number | undefined;
    if (duration !== undefined) end = s + duration;
    else if (to !== undefined) end = to;
    if (end !== undefined && end <= s) {
      return unsupported(`trim end (${end}s) must be after start (${s}s)`);
    }
    trim = {};
    if (start !== undefined && start > 0) trim.start = start;
    if (end !== undefined) trim.end = end;
    if (trim.start === undefined && trim.end === undefined) trim = undefined;
  }

  // --- WebCodecs requirement heuristics -------------------------------------

  // Container changes where codecs are likely incompatible imply a transcode
  // unless the caller explicitly asked for a stream copy.
  const containerNeedsTranscode =
    (outputContainer === 'webm' && inputContainer !== 'webm') ||
    ((inputContainer === 'webm' || inputContainer === 'mkv') && (outputContainer === 'mp4' || outputContainer === 'mov'));

  const requiresVideoCodecs =
    !video.discard &&
    !video.copy &&
    (video.codec !== undefined || videoTransformed || videoEncodeTuned || containerNeedsTranscode);

  const requiresAudioCodecs =
    !audio.discard &&
    !audio.copy &&
    (audio.codec !== undefined || audio.bitrate !== undefined || containerNeedsTranscode);

  return {
    supported: true,
    plan: {
      inputContainer,
      outputContainer,
      trim,
      video,
      audio,
      requiresVideoCodecs,
      requiresAudioCodecs,
      requiresWebCodecs: requiresVideoCodecs || requiresAudioCodecs,
      ignoredFlags,
    },
  };
}

/** Detect which WebCodecs classes exist on the given global object. */
export function detectWebCodecsSupport(globalObj: unknown = globalThis): WebCodecsSupport {
  const g = (globalObj ?? {}) as Record<string, unknown>;
  const has = (name: string): boolean => typeof g[name] === 'function';
  const videoEncoder = has('VideoEncoder');
  const videoDecoder = has('VideoDecoder');
  const audioEncoder = has('AudioEncoder');
  const audioDecoder = has('AudioDecoder');
  const videoOk = videoEncoder && videoDecoder;
  const audioOk = audioEncoder && audioDecoder;
  return {
    videoEncoder,
    videoDecoder,
    audioEncoder,
    audioDecoder,
    video: videoOk,
    audio: audioOk,
    full: videoOk && audioOk,
  };
}

/** Coerce an arbitrary `engine` argument into a MediaEngine (default 'auto'). */
export function normalizeMediaEngine(value: unknown): MediaEngine {
  if (typeof value !== 'string') return 'auto';
  const v = value.trim().toLowerCase();
  return v === 'ffmpeg' || v === 'webcodecs' ? v : 'auto';
}

/**
 * Choose between the WebCodecs fast path and FFmpeg WASM.
 *
 * - `engine: 'ffmpeg'` always selects FFmpeg.
 * - Otherwise the fast path is used when the plan is supported and the
 *   runtime has the WebCodecs classes the plan needs. When `'webcodecs'` was
 *   requested but cannot be honoured, FFmpeg is selected with a reason.
 */
export function selectMediaEngine(
  planResult: FastPathPlanResult,
  support: WebCodecsSupport,
  requested: MediaEngine = 'auto'
): MediaEngineSelection {
  const prefix = requested === 'webcodecs' ? 'webcodecs requested but ' : '';

  if (requested === 'ffmpeg') {
    return { engine: 'ffmpeg', reason: 'engine=ffmpeg requested' };
  }
  if (!planResult.supported) {
    return { engine: 'ffmpeg', reason: `${prefix}${planResult.reason}` };
  }

  const { plan } = planResult;
  if (plan.requiresVideoCodecs && !support.video) {
    return { engine: 'ffmpeg', reason: `${prefix}WebCodecs VideoEncoder/VideoDecoder unavailable` };
  }
  if (plan.requiresAudioCodecs && !support.audio) {
    return { engine: 'ffmpeg', reason: `${prefix}WebCodecs AudioEncoder/AudioDecoder unavailable` };
  }

  return {
    engine: 'webcodecs',
    reason: plan.requiresWebCodecs
      ? 'transcode via mediabunny + WebCodecs'
      : 'stream-copy remux via mediabunny',
  };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

type MediabunnyModule = typeof import('mediabunny');

export interface ExecuteFastPathDeps {
  /** Override the mediabunny loader (tests). */
  loadMediabunny?: () => Promise<MediabunnyModule>;
}

/** Error thrown when the fast path cannot complete; callers fall back. */
export class FastPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FastPathError';
  }
}

function createOutputFormat(mb: MediabunnyModule, container: FastPathContainer) {
  switch (container) {
    case 'mp4':
      return new mb.Mp4OutputFormat({ fastStart: 'in-memory' });
    case 'mov':
      return new mb.MovOutputFormat({ fastStart: 'in-memory' });
    case 'webm':
      return new mb.WebMOutputFormat();
    case 'mkv':
      return new mb.MkvOutputFormat();
  }
}

/**
 * Run a planned conversion through mediabunny (+ WebCodecs when needed).
 * Throws `FastPathError` (or the underlying error) on any failure so the
 * caller can fall back to FFmpeg WASM.
 */
export async function executeFastPath(
  plan: FastPathPlan,
  inputBytes: Uint8Array,
  deps: ExecuteFastPathDeps = {}
): Promise<Uint8Array> {
  const mb = await (deps.loadMediabunny ?? (() => import('mediabunny')))();

  const input = new mb.Input({
    formats: mb.ALL_FORMATS,
    source: new mb.BufferSource(inputBytes),
  });

  try {
    const target = new mb.BufferTarget();
    const output = new mb.Output({
      format: createOutputFormat(mb, plan.outputContainer),
      target,
    });

    const { video, audio } = plan;

    const videoOptions: import('mediabunny').ConversionVideoOptions = video.discard
      ? { discard: true }
      : {
          hardwareAcceleration: 'prefer-hardware',
          ...(video.codec ? { codec: video.codec, forceTranscode: true } : {}),
          ...(video.width !== undefined ? { width: video.width } : {}),
          ...(video.height !== undefined ? { height: video.height } : {}),
          ...(video.width !== undefined && video.height !== undefined ? { fit: 'fill' as const } : {}),
          ...(video.frameRate !== undefined ? { frameRate: video.frameRate } : {}),
          ...(video.bitrate !== undefined
            ? { quality: new mb.Quality({ bitrate: video.bitrate }) }
            : video.quality !== undefined
              ? { quality: new mb.Quality(video.quality) }
              : {}),
        };

    const audioOptions: import('mediabunny').ConversionAudioOptions = audio.discard
      ? { discard: true }
      : {
          ...(audio.codec ? { codec: audio.codec, forceTranscode: true } : {}),
          ...(audio.bitrate !== undefined ? { quality: new mb.Quality({ bitrate: audio.bitrate }) } : {}),
        };

    // Explicit stream copy for every kept track => never transcode; a track
    // that cannot be copied is discarded, which triggers the fallback below.
    const allCopy = (video.discard || video.copy) && (audio.discard || audio.copy);

    const conversion = await mb.Conversion.init({
      input,
      output,
      tracks: 'primary',
      video: videoOptions,
      audio: audioOptions,
      ...(plan.trim ? { trim: plan.trim } : {}),
      ...(allCopy ? { copy: { mode: 'forced' as const } } : {}),
      showWarnings: false,
    });

    const dropped = conversion.discardedTracks.filter((t) => t.reason !== 'discarded_by_user');
    if (dropped.length > 0) {
      const detail = dropped.map((t) => `${t.track?.type ?? 'track'}: ${t.reason}`).join(', ');
      throw new FastPathError(`fast path would drop tracks (${detail})`);
    }
    if (!conversion.isValid) {
      throw new FastPathError('mediabunny conversion is not valid for this input');
    }

    await conversion.execute();

    if (!target.buffer || target.buffer.byteLength === 0) {
      throw new FastPathError('fast path produced no output');
    }
    return new Uint8Array(target.buffer);
  } finally {
    try {
      input.dispose();
    } catch (e) {
      console.debug('mediabunny input dispose failed:', e);
    }
  }
}
