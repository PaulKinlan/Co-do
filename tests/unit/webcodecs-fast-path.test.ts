/**
 * Unit tests for the WebCodecs / mediabunny fast path used by the FFmpeg
 * tool adapter.
 *
 * mediabunny, @ffmpeg/ffmpeg and the WASM loader are all mocked so these run
 * in the plain Node environment.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseTimecode,
  parseBitrate,
  parseFrameRate,
  parseScaleFilter,
  crfToQuality,
  containerForFilename,
  planFastPath,
  detectWebCodecsSupport,
  normalizeMediaEngine,
  selectMediaEngine,
  executeFastPath,
  FastPathError,
  type FastPathPlan,
  type FastPathPlanResult,
  type WebCodecsSupport,
} from '../../src/wasm-tools/adapters/webcodecs-fast-path';
import { parseShellArgs } from '../../src/wasm-tools/adapters/utils';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mb = vi.hoisted(() => {
  const state = {
    initOptions: null as Record<string, any> | null,
    initCalls: 0,
    discardedTracks: [] as Array<{ track: { type: string }; reason: string }>,
    isValid: true,
    initError: null as Error | null,
    executeError: null as Error | null,
    outputBytes: new Uint8Array([0x66, 0x74, 0x79, 0x70]) as Uint8Array,
    disposed: 0,
    lastInput: null as any,
  };

  class Input {
    constructor(public opts: any) {
      state.lastInput = this;
    }
    dispose() {
      state.disposed++;
    }
  }
  class BufferSource {
    constructor(public buffer: any) {}
  }
  class BufferTarget {
    buffer: ArrayBuffer | null = null;
  }
  class Output {
    constructor(public opts: any) {}
  }
  class Mp4OutputFormat {
    kind = 'mp4';
    constructor(public opts?: any) {}
  }
  class MovOutputFormat {
    kind = 'mov';
    constructor(public opts?: any) {}
  }
  class WebMOutputFormat {
    kind = 'webm';
    constructor(public opts?: any) {}
  }
  class MkvOutputFormat {
    kind = 'mkv';
    constructor(public opts?: any) {}
  }
  class Quality {
    constructor(public opts: any) {}
  }
  const Conversion = {
    init: async (opts: any) => {
      state.initCalls++;
      if (state.initError) throw state.initError;
      state.initOptions = opts;
      return {
        isValid: state.isValid,
        discardedTracks: state.discardedTracks,
        execute: async () => {
          if (state.executeError) throw state.executeError;
          const copy = state.outputBytes.slice();
          (opts.output.opts.target as BufferTarget).buffer = copy.buffer;
        },
      };
    },
  };

  const module = {
    Input,
    BufferSource,
    BufferTarget,
    Output,
    Mp4OutputFormat,
    MovOutputFormat,
    WebMOutputFormat,
    MkvOutputFormat,
    Quality,
    Conversion,
    ALL_FORMATS: ['ALL_FORMATS'],
  };

  const reset = () => {
    state.initOptions = null;
    state.initCalls = 0;
    state.discardedTracks = [];
    state.isValid = true;
    state.initError = null;
    state.executeError = null;
    state.outputBytes = new Uint8Array([0x66, 0x74, 0x79, 0x70]);
    state.disposed = 0;
    state.lastInput = null;
  };

  return { state, module, reset };
});

const ff = vi.hoisted(() => {
  const state = {
    loadCalls: 0,
    execArgs: [] as string[][],
    exitCode: 0,
    output: new Uint8Array([9, 8, 7]) as Uint8Array,
  };
  class FFmpeg {
    async load() {
      state.loadCalls++;
    }
    async writeFile() {}
    async exec(a: string[]) {
      state.execArgs.push(a);
      return state.exitCode;
    }
    async readFile() {
      return state.output;
    }
    async deleteFile() {}
  }
  const reset = () => {
    state.loadCalls = 0;
    state.execArgs = [];
    state.exitCode = 0;
    state.output = new Uint8Array([9, 8, 7]);
  };
  return { state, FFmpeg, reset };
});

vi.mock('mediabunny', () => mb.module);
vi.mock('@ffmpeg/ffmpeg', () => ({ FFmpeg: ff.FFmpeg }));
vi.mock('@ffmpeg/util', () => ({ toBlobURL: async () => 'blob:ffmpeg-core-js' }));
vi.mock('../../src/wasm-tools/loader', () => ({
  WasmToolLoader: class {
    async resolveWasmUrl(p: string) {
      return p;
    }
  },
}));

const loadMediabunny = async () => mb.module as unknown as typeof import('mediabunny');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function plan(args: string, inputFilename = 'in.mp4', outputFilename = 'out.mp4'): FastPathPlanResult {
  return planFastPath({ args: parseShellArgs(args), inputFilename, outputFilename });
}

function okPlan(args: string, inputFilename?: string, outputFilename?: string): FastPathPlan {
  const r = plan(args, inputFilename, outputFilename);
  if (!r.supported) throw new Error(`expected supported plan, got: ${r.reason}`);
  return r.plan;
}

function rejectReason(args: string, inputFilename?: string, outputFilename?: string): string {
  const r = plan(args, inputFilename, outputFilename);
  if (r.supported) throw new Error('expected unsupported plan');
  return r.reason;
}

const NO_WEBCODECS: WebCodecsSupport = detectWebCodecsSupport({});
const FULL_WEBCODECS: WebCodecsSupport = detectWebCodecsSupport({
  VideoEncoder: class {},
  VideoDecoder: class {},
  AudioEncoder: class {},
  AudioDecoder: class {},
});

function stubWebCodecs() {
  vi.stubGlobal('VideoEncoder', class {});
  vi.stubGlobal('VideoDecoder', class {});
  vi.stubGlobal('AudioEncoder', class {});
  vi.stubGlobal('AudioDecoder', class {});
}

beforeEach(() => {
  mb.reset();
  ff.reset();
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// parseTimecode & friends
// ---------------------------------------------------------------------------

describe('parseTimecode', () => {
  it.each([
    ['12', 12],
    ['12.5', 12.5],
    ['.5', 0.5],
    ['0', 0],
    ['01:30', 90],
    ['90:00', 5400],
    ['1:02:03', 3723],
    ['01:02:03.5', 3723.5],
    ['00:00:05.250', 5.25],
    ['2s', 2],
    ['500ms', 0.5],
    ['250000us', 0.25],
    [' 00:10 ', 10],
  ])('parses %j as %d seconds', (input, expected) => {
    expect(parseTimecode(input)).toBeCloseTo(expected, 6);
  });

  it.each(['', 'abc', '-5', '1:60', '1:61:00', '1:2:3:4', '1:-3', '1::3', '10m', '1.5:00'])(
    'rejects %j',
    (input) => {
      expect(parseTimecode(input)).toBeNull();
    }
  );
});

describe('parseBitrate', () => {
  it.each([
    ['2M', 2_000_000],
    ['2m', 2_000_000],
    ['2.5M', 2_500_000],
    ['128k', 128_000],
    ['128K', 128_000],
    ['800000', 800_000],
    ['1G', 1_000_000_000],
  ])('parses %j', (input, expected) => {
    expect(parseBitrate(input)).toBe(expected);
  });

  it.each(['fast', '0', '', '2Mb', '-1k'])('rejects %j', (input) => {
    expect(parseBitrate(input)).toBeNull();
  });
});

describe('parseFrameRate', () => {
  it('parses integers, decimals and fractions', () => {
    expect(parseFrameRate('30')).toBe(30);
    expect(parseFrameRate('29.97')).toBeCloseTo(29.97);
    expect(parseFrameRate('30000/1001')).toBeCloseTo(29.97, 2);
  });
  it.each(['0', '30/0', 'abc', '-30', ''])('rejects %j', (input) => {
    expect(parseFrameRate(input)).toBeNull();
  });
});

describe('parseScaleFilter', () => {
  it('parses W:H, aspect placeholders and named params', () => {
    expect(parseScaleFilter('scale=640:360')).toEqual({ ok: true, width: 640, height: 360 });
    expect(parseScaleFilter('scale=640:-1')).toEqual({ ok: true, width: 640, height: undefined });
    expect(parseScaleFilter('scale=-2:720')).toEqual({ ok: true, width: undefined, height: 720 });
    expect(parseScaleFilter('scale=w=1280:h=-2')).toEqual({ ok: true, width: 1280, height: undefined });
  });
  it.each([
    'scale=-1:-1',
    'scale=iw/2:ih/2',
    'scale=640',
    'scale=640:360:flags=lanczos',
    'scale=640:-1,fps=10',
    'hflip',
    'scale=0:360',
  ])('rejects %j', (input) => {
    expect(parseScaleFilter(input).ok).toBe(false);
  });
});

describe('crfToQuality / containerForFilename', () => {
  it('maps crf ranges to quality levels', () => {
    expect(crfToQuality(15)).toBe('very-high');
    expect(crfToQuality(23)).toBe('high');
    expect(crfToQuality(28)).toBe('medium');
    expect(crfToQuality(32)).toBe('low');
    expect(crfToQuality(45)).toBe('very-low');
  });
  it('maps extensions to containers', () => {
    expect(containerForFilename('a.MP4')).toBe('mp4');
    expect(containerForFilename('a.m4v')).toBe('mp4');
    expect(containerForFilename('a.mov')).toBe('mov');
    expect(containerForFilename('a.webm')).toBe('webm');
    expect(containerForFilename('a.b.mkv')).toBe('mkv');
    expect(containerForFilename('a.gif')).toBeNull();
    expect(containerForFilename('noext')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// planFastPath
// ---------------------------------------------------------------------------

describe('planFastPath — accepted', () => {
  it('trim + stream copy does not require WebCodecs', () => {
    const p = okPlan('-ss 00:00:10 -to 00:00:20 -c copy');
    expect(p.trim).toEqual({ start: 10, end: 20 });
    expect(p.video.copy).toBe(true);
    expect(p.audio.copy).toBe(true);
    expect(p.requiresWebCodecs).toBe(false);
    expect(p.inputContainer).toBe('mp4');
    expect(p.outputContainer).toBe('mp4');
  });

  it('-ss with -t computes end from duration', () => {
    expect(okPlan('-ss 5 -t 3 -c copy').trim).toEqual({ start: 5, end: 8 });
  });

  it('-t takes precedence over -to', () => {
    expect(okPlan('-ss 2 -to 100 -t 3').trim).toEqual({ start: 2, end: 5 });
  });

  it('-to only produces an end-only trim; -ss 0 is dropped', () => {
    expect(okPlan('-to 1:00 -c copy').trim).toEqual({ end: 60 });
    expect(okPlan('-ss 0 -c copy').trim).toBeUndefined();
  });

  it('accepts -c:v copy / -c:a copy / -codec copy / -vcodec copy', () => {
    expect(okPlan('-c:v copy -c:a copy').requiresWebCodecs).toBe(false);
    expect(okPlan('-codec copy').video.copy).toBe(true);
    expect(okPlan('-vcodec copy -acodec copy').audio.copy).toBe(true);
  });

  it('transcode with codecs and bitrates requires WebCodecs', () => {
    const p = okPlan('-c:v libx264 -b:v 2M -c:a aac -b:a 128k');
    expect(p.video).toMatchObject({ codec: 'avc', bitrate: 2_000_000, copy: false });
    expect(p.audio).toMatchObject({ codec: 'aac', bitrate: 128_000 });
    expect(p.requiresVideoCodecs).toBe(true);
    expect(p.requiresAudioCodecs).toBe(true);
    expect(p.requiresWebCodecs).toBe(true);
  });

  it.each([
    ['libx264', 'avc'],
    ['h264', 'avc'],
    ['libx265', 'hevc'],
    ['hevc', 'hevc'],
    ['libvpx-vp9', 'vp9'],
    ['vp9', 'vp9'],
    ['libaom-av1', 'av1'],
    ['libsvtav1', 'av1'],
    ['av1', 'av1'],
  ])('maps -c:v %s to %s', (enc, codec) => {
    expect(okPlan(`-c:v ${enc}`, 'in.mp4', 'out.mkv').video.codec).toBe(codec);
  });

  it('maps libvpx/vp8 for webm output', () => {
    expect(okPlan('-c:v libvpx -c:a libopus', 'in.mp4', 'out.webm').video.codec).toBe('vp8');
    expect(okPlan('-c:v vp8 -c:a opus', 'in.mp4', 'out.webm').audio.codec).toBe('opus');
  });

  it('mp4 -> webm with vp9/opus', () => {
    const p = okPlan('-c:v libvpx-vp9 -c:a libopus', 'clip.mp4', 'clip.webm');
    expect(p.outputContainer).toBe('webm');
    expect(p.video.codec).toBe('vp9');
    expect(p.audio.codec).toBe('opus');
  });

  it('scale with aspect placeholders requires video codecs only', () => {
    const p = okPlan('-vf scale=640:-1');
    expect(p.video.width).toBe(640);
    expect(p.video.height).toBeUndefined();
    expect(p.requiresVideoCodecs).toBe(true);
    expect(p.requiresAudioCodecs).toBe(false);
    expect(okPlan('-vf "scale=-2:720"').video.height).toBe(720);
    expect(okPlan('-filter:v scale=320:240').video).toMatchObject({ width: 320, height: 240 });
  });

  it('-r sets frame rate', () => {
    const p = okPlan('-r 30');
    expect(p.video.frameRate).toBe(30);
    expect(p.requiresVideoCodecs).toBe(true);
  });

  it('-an / -vn discard tracks', () => {
    const an = okPlan('-an -c:v copy');
    expect(an.audio.discard).toBe(true);
    expect(an.requiresWebCodecs).toBe(false);
    const vn = okPlan('-vn -c:a aac', 'in.mov', 'out.m4v');
    expect(vn.video.discard).toBe(true);
    expect(vn.requiresVideoCodecs).toBe(false);
    expect(vn.requiresAudioCodecs).toBe(true);
  });

  it('ignores -y, -movflags +faststart, -hide_banner, -preset', () => {
    const p = okPlan('-y -hide_banner -c copy -movflags +faststart', 'a.m4v', 'b.mov');
    expect(p.ignoredFlags).toEqual(['-y', '-hide_banner', '-movflags +faststart']);
    expect(okPlan('-c:v libx264 -preset fast -crf 23').ignoredFlags).toContain('-preset fast');
  });

  it('-crf maps to a quality level', () => {
    expect(okPlan('-c:v libx264 -crf 23').video.quality).toBe('high');
  });

  it('empty args is a plain remux', () => {
    const p = okPlan('', 'in.mp4', 'out.mkv');
    expect(p.requiresWebCodecs).toBe(false);
    expect(p.trim).toBeUndefined();
  });

  it('container changes with likely codec mismatch require WebCodecs unless copying', () => {
    expect(okPlan('', 'in.mkv', 'out.mp4').requiresWebCodecs).toBe(true);
    expect(okPlan('', 'in.mp4', 'out.webm').requiresWebCodecs).toBe(true);
    expect(okPlan('-c copy', 'in.mkv', 'out.mp4').requiresWebCodecs).toBe(false);
    expect(okPlan('', 'in.webm', 'out.mkv').requiresWebCodecs).toBe(false);
  });
});

describe('planFastPath — rejected', () => {
  it.each([
    ['in.mp4', 'out.gif', /output container "\.gif"/],
    ['in.mp4', 'out.mp3', /output container "\.mp3"/],
    ['in.mp4', 'out.wav', /output container "\.wav"/],
    ['in.avi', 'out.mp4', /input container "\.avi"/],
    ['input', 'out.mp4', /input container/],
  ])('rejects %s -> %s', (input, output, reason) => {
    expect(rejectReason('-c copy', input, output)).toMatch(reason);
  });

  it.each([
    ['-filter_complex "[0:v]scale=2:2"', /-filter_complex/],
    ['-map 0:v', /-map/],
    ['-vf "scale=640:-1,fps=10"', /filter chain/],
    ['-vf hflip', /only scale/],
    ['-vf scale=iw/2:ih/2', /expressions/],
    ['-c libx264', /use -c:v/],
    ['-c:v prores', /video encoder "prores"/],
    ['-c:a libmp3lame', /audio encoder "libmp3lame"/],
    ['-an -vn', /empty output/],
    ['-c:v copy -vf scale=640:-1', /stream copy cannot be combined/],
    ['-c copy -b:v 1M', /stream copy cannot be combined/],
    ['-c:a copy -b:a 96k', /-b:a/],
    ['-c copy -c:v libx264', /conflicting video/],
    ['-ss abc', /invalid time/],
    ['-ss 10 -to 5', /must be after start/],
    ['-ss', /requires a value/],
    ['-b:v fast', /invalid bitrate/],
    ['-r 0', /invalid frame rate/],
    ['-crf high', /invalid -crf/],
    ['-movflags frag_keyframe', /only \+faststart/],
    ['-pix_fmt yuv420p', /"-pix_fmt" is not supported/],
    ['-i other.mp4', /"-i" is not supported/],
  ])('rejects %j', (args, reason) => {
    expect(rejectReason(args)).toMatch(reason);
  });

  it('rejects codecs the output container cannot carry', () => {
    expect(rejectReason('-c:v libx264', 'in.mp4', 'out.webm')).toMatch(/cannot be written to a webm/);
    expect(rejectReason('-c:a aac', 'in.mp4', 'out.webm')).toMatch(/audio codec "aac"/);
    expect(rejectReason('-c:v libvpx', 'in.mp4', 'out.mp4')).toMatch(/vp8/);
  });
});

// ---------------------------------------------------------------------------
// Support detection & engine selection
// ---------------------------------------------------------------------------

describe('detectWebCodecsSupport', () => {
  it('reports nothing for an empty global', () => {
    expect(NO_WEBCODECS).toEqual({
      videoEncoder: false,
      videoDecoder: false,
      audioEncoder: false,
      audioDecoder: false,
      video: false,
      audio: false,
      full: false,
    });
  });

  it('reports full support when all classes exist', () => {
    expect(FULL_WEBCODECS.full).toBe(true);
  });

  it('reports partial support', () => {
    const s = detectWebCodecsSupport({ VideoEncoder: class {}, VideoDecoder: class {}, AudioEncoder: {} });
    expect(s.video).toBe(true);
    expect(s.audio).toBe(false);
    expect(s.full).toBe(false);
  });

  it('defaults to globalThis (no WebCodecs in Node)', () => {
    expect(detectWebCodecsSupport().full).toBe(false);
    stubWebCodecs();
    expect(detectWebCodecsSupport().full).toBe(true);
  });

  it('tolerates null/undefined', () => {
    expect(detectWebCodecsSupport(null).full).toBe(false);
  });
});

describe('normalizeMediaEngine', () => {
  it('normalizes values', () => {
    expect(normalizeMediaEngine(undefined)).toBe('auto');
    expect(normalizeMediaEngine('FFmpeg')).toBe('ffmpeg');
    expect(normalizeMediaEngine(' webcodecs ')).toBe('webcodecs');
    expect(normalizeMediaEngine('gpu')).toBe('auto');
    expect(normalizeMediaEngine(42)).toBe('auto');
  });
});

describe('selectMediaEngine', () => {
  it('honours engine=ffmpeg', () => {
    const s = selectMediaEngine(plan('-c copy'), FULL_WEBCODECS, 'ffmpeg');
    expect(s.engine).toBe('ffmpeg');
    expect(s.reason).toMatch(/engine=ffmpeg/);
  });

  it('falls back to ffmpeg for unsupported plans with the planner reason', () => {
    const s = selectMediaEngine(plan('-c copy', 'in.mp4', 'out.gif'), FULL_WEBCODECS);
    expect(s.engine).toBe('ffmpeg');
    expect(s.reason).toMatch(/\.gif/);
  });

  it('prefixes the reason when webcodecs was explicitly requested', () => {
    const s = selectMediaEngine(plan('-map 0'), FULL_WEBCODECS, 'webcodecs');
    expect(s.engine).toBe('ffmpeg');
    expect(s.reason).toMatch(/^webcodecs requested but/);
  });

  it('copy/trim remux uses the fast path even without WebCodecs', () => {
    const s = selectMediaEngine(plan('-ss 1 -t 2 -c copy'), NO_WEBCODECS);
    expect(s.engine).toBe('webcodecs');
    expect(s.reason).toMatch(/stream-copy/);
  });

  it('transcode without WebCodecs falls back to ffmpeg', () => {
    const s = selectMediaEngine(plan('-c:v libx264'), NO_WEBCODECS);
    expect(s.engine).toBe('ffmpeg');
    expect(s.reason).toMatch(/VideoEncoder/);
  });

  it('audio transcode needs audio WebCodecs only', () => {
    const videoOnly = detectWebCodecsSupport({ VideoEncoder: class {}, VideoDecoder: class {} });
    expect(selectMediaEngine(plan('-vn -c:a aac'), videoOnly).reason).toMatch(/AudioEncoder/);
    expect(selectMediaEngine(plan('-c:v libx264 -an'), videoOnly).engine).toBe('webcodecs');
  });

  it('transcode with WebCodecs uses the fast path', () => {
    const s = selectMediaEngine(plan('-c:v libx264 -vf scale=640:-2'), FULL_WEBCODECS, 'auto');
    expect(s.engine).toBe('webcodecs');
    expect(s.reason).toMatch(/transcode/);
  });
});

// ---------------------------------------------------------------------------
// executeFastPath (mediabunny mocked)
// ---------------------------------------------------------------------------

describe('executeFastPath', () => {
  const input = new Uint8Array([1, 2, 3, 4]);

  it('runs a forced-copy trim conversion and returns bytes', async () => {
    const out = await executeFastPath(okPlan('-ss 10 -to 20 -c copy'), input, { loadMediabunny });
    expect(Array.from(out)).toEqual(Array.from(mb.state.outputBytes));

    const opts = mb.state.initOptions!;
    expect(opts.trim).toEqual({ start: 10, end: 20 });
    expect(opts.copy).toEqual({ mode: 'forced' });
    expect(opts.tracks).toBe('primary');
    expect(opts.video).toMatchObject({ hardwareAcceleration: 'prefer-hardware' });
    expect(opts.video.codec).toBeUndefined();
    expect(opts.output.opts.format.kind).toBe('mp4');
    expect(opts.output.opts.format.opts).toEqual({ fastStart: 'in-memory' });
    expect(mb.state.lastInput.opts.formats).toEqual(['ALL_FORMATS']);
    expect(mb.state.lastInput.opts.source.buffer).toBe(input);
    expect(mb.state.disposed).toBe(1);
  });

  it('maps transcode options onto mediabunny conversion options', async () => {
    await executeFastPath(
      okPlan('-c:v libx264 -b:v 2M -vf scale=640:360 -r 24 -c:a aac -b:a 128k'),
      input,
      { loadMediabunny }
    );
    const opts = mb.state.initOptions!;
    expect(opts.copy).toBeUndefined();
    expect(opts.trim).toBeUndefined();
    expect(opts.video).toMatchObject({
      codec: 'avc',
      forceTranscode: true,
      width: 640,
      height: 360,
      fit: 'fill',
      frameRate: 24,
      hardwareAcceleration: 'prefer-hardware',
    });
    expect(opts.video.quality.opts).toEqual({ bitrate: 2_000_000 });
    expect(opts.audio).toMatchObject({ codec: 'aac', forceTranscode: true });
    expect(opts.audio.quality.opts).toEqual({ bitrate: 128_000 });
  });

  it('uses crf-derived quality and aspect-preserving scale', async () => {
    await executeFastPath(okPlan('-c:v libx264 -crf 30 -vf scale=-2:480'), input, { loadMediabunny });
    const v = mb.state.initOptions!.video;
    expect(v.quality.opts).toBe('low');
    expect(v.height).toBe(480);
    expect(v).not.toHaveProperty('width');
    expect(v).not.toHaveProperty('fit');
  });

  it('discards audio for -an and picks the output format class', async () => {
    await executeFastPath(okPlan('-an -c:v libvpx-vp9', 'in.mp4', 'out.webm'), input, { loadMediabunny });
    expect(mb.state.initOptions!.audio).toEqual({ discard: true });
    expect(mb.state.initOptions!.output.opts.format.kind).toBe('webm');

    await executeFastPath(okPlan('-c copy', 'in.mp4', 'out.mkv'), input, { loadMediabunny });
    expect(mb.state.initOptions!.output.opts.format.kind).toBe('mkv');

    await executeFastPath(okPlan('-c copy', 'in.mp4', 'out.mov'), input, { loadMediabunny });
    expect(mb.state.initOptions!.output.opts.format.kind).toBe('mov');
  });

  it('does not force copy when only one track is copied', async () => {
    await executeFastPath(okPlan('-c:v copy -c:a aac'), input, { loadMediabunny });
    expect(mb.state.initOptions!.copy).toBeUndefined();
  });

  it('throws FastPathError when a track would be dropped (and disposes input)', async () => {
    mb.state.discardedTracks = [{ track: { type: 'video' }, reason: 'cannot_copy' }];
    await expect(executeFastPath(okPlan('-c copy'), input, { loadMediabunny })).rejects.toThrow(
      /video: cannot_copy/
    );
    await expect(executeFastPath(okPlan('-c copy'), input, { loadMediabunny })).rejects.toBeInstanceOf(
      FastPathError
    );
    expect(mb.state.disposed).toBe(2);
  });

  it('allows tracks discarded by the user', async () => {
    mb.state.discardedTracks = [{ track: { type: 'audio' }, reason: 'discarded_by_user' }];
    await expect(executeFastPath(okPlan('-an -c:v copy'), input, { loadMediabunny })).resolves.toBeInstanceOf(
      Uint8Array
    );
  });

  it('throws when the conversion is invalid', async () => {
    mb.state.isValid = false;
    await expect(executeFastPath(okPlan('-c copy'), input, { loadMediabunny })).rejects.toThrow(/not valid/);
  });

  it('propagates execute errors and still disposes input', async () => {
    mb.state.executeError = new Error('encoder exploded');
    await expect(executeFastPath(okPlan('-c:v libx264'), input, { loadMediabunny })).rejects.toThrow(
      'encoder exploded'
    );
    expect(mb.state.disposed).toBe(1);
  });

  it('throws when no output is produced', async () => {
    mb.state.outputBytes = new Uint8Array(0);
    await expect(executeFastPath(okPlan('-c copy'), input, { loadMediabunny })).rejects.toThrow(/no output/);
  });

  it('uses the dynamic mediabunny import by default', async () => {
    const out = await executeFastPath(okPlan('-c copy'), input);
    expect(out.length).toBe(4);
    expect(mb.state.initCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// ffmpeg-adapter integration (fast path + fallback)
// ---------------------------------------------------------------------------

describe('ffmpeg-adapter fast path / fallback', () => {
  const wasm = new ArrayBuffer(8);
  const media = new Uint8Array([10, 20, 30]);

  async function loadAdapter() {
    vi.resetModules();
    return import('../../src/wasm-tools/adapters/ffmpeg-adapter');
  }

  function baseArgs(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      inputFilename: 'in.mp4',
      outputFilename: 'out.mp4',
      args: '-ss 1 -t 2 -c copy',
      _stdinBinary: media,
      ...extra,
    };
  }

  it('validates arguments before loading anything', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, { args: '-c copy' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('Missing required arguments');
    expect(ff.state.loadCalls).toBe(0);
    expect(mb.state.initCalls).toBe(0);
  });

  it('reports missing input media', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, { ...baseArgs(), _stdinBinary: undefined });
    expect(r.error).toBe('No input media provided');
    expect(ff.state.loadCalls).toBe(0);
  });

  it('serves a copy/trim via mediabunny without loading FFmpeg WASM', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs());
    expect(r.success).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(Array.from(r.stdoutBinary!)).toEqual(Array.from(mb.state.outputBytes));
    expect(r.stdout).toBe(Buffer.from(mb.state.outputBytes).toString('base64'));
    expect(r.stderr).toMatch(/^\[fast-path\] mediabunny\/WebCodecs/);
    expect(r.stderr).toMatch(/FFmpeg WASM not loaded/);
    expect(mb.state.initOptions!.trim).toEqual({ start: 1, end: 3 });
    expect(ff.state.loadCalls).toBe(0);
    expect(ff.state.execArgs).toHaveLength(0);
  });

  it('accepts base64 input for the fast path', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, {
      ...baseArgs(),
      _stdinBinary: undefined,
      input: Buffer.from(media).toString('base64'),
    });
    expect(r.success).toBe(true);
    expect(Array.from(mb.state.lastInput.opts.source.buffer)).toEqual(Array.from(media));
  });

  it('falls back to FFmpeg when the fast path throws', async () => {
    mb.state.executeError = new Error('decoder unsupported');
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs());
    expect(r.success).toBe(true);
    expect(Array.from(r.stdoutBinary!)).toEqual([9, 8, 7]);
    expect(r.stderr).toMatch(/\[fast-path\] failed \(decoder unsupported\); fell back to FFmpeg WASM/);
    expect(ff.state.loadCalls).toBe(1);
    expect(ff.state.execArgs[0]).toEqual(['-i', 'in.mp4', '-ss', '1', '-t', '2', '-c', 'copy', 'out.mp4']);
    expect(console.debug).toHaveBeenCalled();
  });

  it('falls back when Conversion.init rejects or would drop tracks', async () => {
    mb.state.initError = new Error('UnsupportedInputFormatError');
    let { execute } = await loadAdapter();
    let r = await execute(wasm, baseArgs());
    expect(r.success).toBe(true);
    expect(r.stderr).toMatch(/UnsupportedInputFormatError/);

    mb.reset();
    mb.state.discardedTracks = [{ track: { type: 'audio' }, reason: 'undecodable_source_codec' }];
    ({ execute } = await loadAdapter());
    r = await execute(wasm, baseArgs());
    expect(r.success).toBe(true);
    expect(r.stderr).toMatch(/audio: undecodable_source_codec/);
    expect(ff.state.execArgs.length).toBeGreaterThan(0);
  });

  it('includes the fallback note when FFmpeg also fails', async () => {
    mb.state.executeError = new Error('boom');
    ff.state.exitCode = 1;
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs());
    expect(r.success).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/fell back to FFmpeg WASM\nFFmpeg exited with code 1/);
    expect(r.error).toBe('FFmpeg exited with code 1');
  });

  it('uses FFmpeg silently for unsupported args in auto mode', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs({ args: '-vf fps=10', outputFilename: 'out.gif' }));
    expect(r.success).toBe(true);
    expect(r.stderr).toBe('');
    expect(mb.state.initCalls).toBe(0);
    expect(ff.state.execArgs[0]).toEqual(['-i', 'in.mp4', '-vf', 'fps=10', 'out.gif']);
  });

  it('engine=ffmpeg skips the fast path entirely', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs({ engine: 'ffmpeg' }));
    expect(r.success).toBe(true);
    expect(r.stderr).toBe('');
    expect(mb.state.initCalls).toBe(0);
    expect(ff.state.loadCalls).toBe(1);
  });

  it('engine=webcodecs explains why it fell back', async () => {
    const { execute } = await loadAdapter();
    const r = await execute(wasm, baseArgs({ engine: 'webcodecs', args: '-map 0:v' }));
    expect(r.success).toBe(true);
    expect(r.stderr).toMatch(/\[fast-path\] webcodecs requested but argument "-map"/);
    expect(mb.state.initCalls).toBe(0);
  });

  it('transcode without WebCodecs uses FFmpeg; with WebCodecs uses the fast path', async () => {
    let { execute } = await loadAdapter();
    let r = await execute(wasm, baseArgs({ args: '-c:v libx264 -crf 23' }));
    expect(r.success).toBe(true);
    expect(mb.state.initCalls).toBe(0);
    expect(ff.state.loadCalls).toBe(1);

    ff.reset();
    stubWebCodecs();
    ({ execute } = await loadAdapter());
    r = await execute(wasm, baseArgs({ args: '-c:v libx264 -crf 23' }));
    expect(r.success).toBe(true);
    expect(r.stderr).toMatch(/transcode via mediabunny \+ WebCodecs/);
    expect(mb.state.initOptions!.video).toMatchObject({ codec: 'avc', forceTranscode: true });
    expect(ff.state.loadCalls).toBe(0);
  });
});
