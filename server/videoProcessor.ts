import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import {
  createInpaintState,
  inpaintRegionInRgbFrame,
  type BoxRect,
  type InpaintState,
} from './inpaint.ts';
import type {
  AspectRatioOption,
  CaptionStyleOption,
  ClipCaption,
  VideoMetadata,
  WatermarkKeyframe,
  WatermarkRegion,
} from './types.ts';

const execFileAsync = promisify(execFile);

function resolveBinary(candidate: string | null | undefined, fallbackName: string): string {
  if (candidate && fs.existsSync(candidate)) {
    try {
      fs.chmodSync(candidate, 0o755);
    } catch {
      // Ignore chmod errors on read-only mounts
    }
    return candidate;
  }
  return fallbackName;
}

export const FFMPEG_BIN = resolveBinary(
  typeof ffmpegStatic === 'string' ? ffmpegStatic : null,
  'ffmpeg'
);

export const FFPROBE_BIN = resolveBinary(
  ffprobeStatic?.path ?? null,
  'ffprobe'
);

export function resolveSafePath(baseDir: string, fileName: string): string {
  const safeBase = path.resolve(baseDir);
  const resolved = path.resolve(safeBase, fileName);
  if (resolved !== safeBase && !resolved.startsWith(safeBase + path.sep)) {
    throw new Error('Invalid file path outside workspace boundary');
  }
  return resolved;
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function parseFps(rateStr: string | undefined): number {
  if (!rateStr) return 30;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num)) {
      return Number((num / den).toFixed(3));
    }
  }
  const n = Number(rateStr);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(3)) : 30;
}

export async function probeVideo(filePath: string): Promise<VideoMetadata> {
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );

  const info = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string; size?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
    }>;
  };

  const videoStream = info.streams?.find((s) => s.codec_type === 'video');
  const audioStream = info.streams?.find((s) => s.codec_type === 'audio');

  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error('No valid video stream found in the uploaded file.');
  }

  const stat = fs.statSync(filePath);
  const durationSec = Math.max(0.5, Number(info.format?.duration) || 0);

  return {
    width: videoStream.width,
    height: videoStream.height,
    durationSec: Number(durationSec.toFixed(2)),
    fps: parseFps(videoStream.avg_frame_rate || videoStream.r_frame_rate),
    videoCodec: videoStream.codec_name || 'h264',
    audioCodec: audioStream?.codec_name ?? null,
    hasAudio: Boolean(audioStream),
    bitrate: Number(info.format?.bit_rate) || 0,
    fileSizeBytes: Number(info.format?.size) || stat.size,
  };
}

export async function extractSampleFrames(
  filePath: string,
  durationSec: number,
  count: number,
  outDir: string,
  maxWidth = 960
): Promise<Array<{ timestamp: number; filePath: string; base64Jpeg: string }>> {
  fs.mkdirSync(outDir, { recursive: true });
  const safeCount = Math.max(1, Math.min(24, count));
  const results: Array<{ timestamp: number; filePath: string; base64Jpeg: string }> = [];

  for (let i = 0; i < safeCount; i++) {
    const ratio = safeCount === 1 ? 0.5 : i / (safeCount - 1);
    const ts = Number(
      Math.max(
        0.1,
        Math.min(durationSec - 0.15, ratio * (durationSec * 0.94) + durationSec * 0.03)
      ).toFixed(2)
    );
    const outPath = resolveSafePath(outDir, `frame_${i.toString().padStart(3, '0')}.jpg`);

    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-ss',
        ts.toString(),
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${maxWidth},iw)':-2`,
        '-q:v',
        '4',
        outPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );

    if (fs.existsSync(outPath)) {
      const buf = fs.readFileSync(outPath);
      results.push({
        timestamp: ts,
        filePath: outPath,
        base64Jpeg: buf.toString('base64'),
      });
    }
  }

  return results;
}

function interpolateRegionAtTime(
  region: WatermarkRegion,
  timeSec: number,
  frameW: number,
  frameH: number
): BoxRect | null {
  const kfs = region.keyframes;
  if (!kfs || kfs.length === 0) return null;

  let chosen: WatermarkKeyframe | null = null;
  if (kfs.length === 1) {
    chosen = kfs[0].visible ? kfs[0] : null;
  } else if (timeSec <= kfs[0].timestamp) {
    chosen = kfs[0].visible ? kfs[0] : null;
  } else if (timeSec >= kfs[kfs.length - 1].timestamp) {
    const last = kfs[kfs.length - 1];
    chosen = last.visible ? last : null;
  } else {
    for (let i = 0; i < kfs.length - 1; i++) {
      const a = kfs[i];
      const b = kfs[i + 1];
      if (timeSec >= a.timestamp && timeSec <= b.timestamp) {
        if (!a.visible && !b.visible) {
          chosen = null;
          break;
        }
        if (!a.visible) {
          chosen = timeSec > (a.timestamp + b.timestamp) / 2 ? b : null;
          break;
        }
        if (!b.visible) {
          chosen = timeSec < (a.timestamp + b.timestamp) / 2 ? a : null;
          break;
        }
        const jumpDist = Math.hypot(b.xPct - a.xPct, b.yPct - a.yPct);
        if (jumpDist > 22) {
          chosen = timeSec < (a.timestamp + b.timestamp) / 2 ? a : b;
        } else {
          const span = Math.max(0.001, b.timestamp - a.timestamp);
          const u = (timeSec - a.timestamp) / span;
          chosen = {
            timestamp: timeSec,
            xPct: a.xPct + (b.xPct - a.xPct) * u,
            yPct: a.yPct + (b.yPct - a.yPct) * u,
            widthPct: a.widthPct + (b.widthPct - a.widthPct) * u,
            heightPct: a.heightPct + (b.heightPct - a.heightPct) * u,
            visible: true,
          };
        }
        break;
      }
    }
  }

  if (!chosen) return null;

  const x = Math.max(2, Math.min(frameW - 6, Math.round((chosen.xPct / 100) * frameW)));
  const y = Math.max(2, Math.min(frameH - 6, Math.round((chosen.yPct / 100) * frameH)));
  const w = Math.max(4, Math.min(frameW - x - 2, Math.round((chosen.widthPct / 100) * frameW)));
  const h = Math.max(4, Math.min(frameH - y - 2, Math.round((chosen.heightPct / 100) * frameH)));
  return { x, y, w, h };
}

function runFfmpegWithProgress(
  args: string[],
  totalDurationSec: number,
  onProgress?: (pct: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';

    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      const match = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
      if (match && totalDurationSec > 0 && onProgress) {
        const secs =
          Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        const pct = Math.max(1, Math.min(99, Math.round((secs / totalDurationSec) * 100)));
        onProgress(pct);
      }
    });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) {
        onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`FFmpeg failed (code ${code}): ${stderrTail.slice(-500)}`));
      }
    });
  });
}

/**
 * Removes static and moving watermarks using background-matched exemplar patch inpainting,
 * preserving original video resolution, fps, and original audio without blurry rectangle smears.
 */
export async function removeWatermarks(params: {
  inputPath: string;
  outputPath: string;
  workDir: string;
  metadata: VideoMetadata;
  regions: WatermarkRegion[];
  onProgress?: (pct: number) => void;
}): Promise<void> {
  const { inputPath, outputPath, workDir, metadata, regions, onProgress } = params;
  const activeRegions = regions
    .filter((r) => r.enabled && r.keyframes.some((k) => k.visible))
    .map((r) => ({
      ...r,
      keyframes: [...r.keyframes].sort((a, b) => a.timestamp - b.timestamp),
    }));

  if (activeRegions.length === 0) {
    throw new Error('Select at least one active watermark region to remove.');
  }

  fs.mkdirSync(workDir, { recursive: true });

  const frameW = metadata.width - (metadata.width % 2);
  const frameH = metadata.height - (metadata.height % 2);
  const fps = Math.max(1, metadata.fps || 30);
  const frameByteSize = frameW * frameH * 3;
  const estTotalFrames = Math.max(1, Math.round(metadata.durationSec * fps));

  const mp4CopyableAudio = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);
  const audioArgs = !metadata.hasAudio
    ? ['-an']
    : metadata.audioCodec && mp4CopyableAudio.has(metadata.audioCodec)
      ? ['-map', '1:a?', '-c:a', 'copy']
      : ['-map', '1:a?', '-c:a', 'aac', '-b:a', '192k'];

  await new Promise<void>((resolve, reject) => {
    const decoder = spawn(
      FFMPEG_BIN,
      [
        '-i',
        inputPath,
        ...(frameW !== metadata.width || frameH !== metadata.height
          ? ['-vf', `scale=${frameW}:${frameH}`]
          : []),
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const encoder = spawn(
      FFMPEG_BIN,
      [
        '-y',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        '-s',
        `${frameW}x${frameH}`,
        '-r',
        fps.toString(),
        '-i',
        'pipe:0',
        '-i',
        inputPath,
        '-map',
        '0:v',
        '-c:v',
        'libx264',
        '-crf',
        '15',
        '-preset',
        'fast',
        '-pix_fmt',
        'yuv420p',
        ...audioArgs,
        '-movflags',
        '+faststart',
        outputPath,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] }
    );

    let decStderr = '';
    let encStderr = '';
    let failed = false;
    let decDone = false;
    let frameIndex = 0;

    const states = new Map<string, InpaintState>();
    for (const r of activeRegions) {
      states.set(r.id, createInpaintState());
    }

    const abortAll = (err: Error) => {
      if (failed) return;
      failed = true;
      decoder.kill('SIGKILL');
      encoder.kill('SIGKILL');
      reject(err);
    };

    decoder.stderr.on('data', (c: Buffer) => {
      decStderr = (decStderr + c.toString()).slice(-2000);
    });
    encoder.stderr.on('data', (c: Buffer) => {
      encStderr = (encStderr + c.toString()).slice(-2000);
    });

    decoder.on('error', (err) => abortAll(err));
    encoder.on('error', (err) => abortAll(err));
    encoder.stdin.on('error', (err) => {
      if (!failed) abortAll(err);
    });

    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    decoder.stdout.on('data', (chunk: Buffer) => {
      if (failed) return;
      carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;

      while (carry.length >= frameByteSize) {
        const frameBuf = Buffer.from(carry.subarray(0, frameByteSize));
        carry = carry.subarray(frameByteSize);

        const timeSec = frameIndex / fps;
        for (const region of activeRegions) {
          const box = interpolateRegionAtTime(region, timeSec, frameW, frameH);
          if (box) {
            inpaintRegionInRgbFrame(
              frameBuf,
              frameW,
              frameH,
              box,
              states.get(region.id)
            );
          }
        }

        frameIndex++;
        if (onProgress && frameIndex % 5 === 0) {
          const pct = Math.max(
            2,
            Math.min(96, Math.round((frameIndex / estTotalFrames) * 96))
          );
          onProgress(pct);
        }

        const ok = encoder.stdin.write(frameBuf);
        if (!ok) {
          decoder.stdout.pause();
          encoder.stdin.once('drain', () => {
            if (!failed) decoder.stdout.resume();
          });
        }
      }
    });

    decoder.stdout.on('end', () => {
      decDone = true;
      if (!failed) {
        encoder.stdin.end();
      }
    });

    decoder.on('close', (code) => {
      if (code !== 0 && !failed) {
        abortAll(new Error(`Video decode failed (code ${code}): ${decStderr.slice(-400)}`));
      }
    });

    encoder.on('close', (code) => {
      if (failed) return;
      if (code === 0 && decDone) {
        onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`Video encode failed (code ${code}): ${encStderr.slice(-400)}`));
      }
    });
  });
}

export async function extractAudioChunksForLongVideo(
  inputPath: string,
  outDir: string
): Promise<Array<{ index: number; filePath: string; offsetSec: number; durationSec: number }>> {
  fs.mkdirSync(outDir, { recursive: true });
  const pattern = resolveSafePath(outDir, 'chunk_%03d.mp3');

  // Extract lightweight 16kHz mono 32kbps MP3 split into 10-minute (600s) chunks (~2.4 MB each)
  await execFileAsync(
    FFMPEG_BIN,
    [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '32k',
      '-f',
      'segment',
      '-segment_time',
      '600',
      '-reset_timestamps',
      '1',
      pattern,
    ],
    { maxBuffer: 20 * 1024 * 1024 }
  );

  const files = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith('chunk_') && f.endsWith('.mp3'))
    .sort();

  const chunks: Array<{
    index: number;
    filePath: string;
    offsetSec: number;
    durationSec: number;
  }> = [];

  let cumulativeOffset = 0;
  for (let i = 0; i < files.length; i++) {
    const chunkPath = resolveSafePath(outDir, files[i]);
    const { stdout } = await execFileAsync(FFPROBE_BIN, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      chunkPath,
    ]);
    const parsed = JSON.parse(stdout) as { format?: { duration?: string } };
    const chunkDur = Number(parsed.format?.duration) || 0;
    if (chunkDur > 0.2) {
      chunks.push({
        index: i,
        filePath: chunkPath,
        offsetSec: Number(cumulativeOffset.toFixed(2)),
        durationSec: Number(chunkDur.toFixed(2)),
      });
      cumulativeOffset += chunkDur;
    }
  }

  return chunks;
}

function formatSrtTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s
    .toString()
    .padStart(2, '0')},${ms.toString().padStart(3, '0')}`;
}

function formatVttTime(sec: number): string {
  return formatSrtTime(sec).replace(',', '.');
}

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${cs
    .toString()
    .padStart(2, '0')}`;
}

export function buildSrtContent(captions: ClipCaption[]): string {
  return captions
    .map(
      (c, i) =>
        `${i + 1}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${c.text}\n`
    )
    .join('\n');
}

export function buildVttContent(captions: ClipCaption[]): string {
  const body = captions
    .map(
      (c) =>
        `${formatVttTime(c.startSec)} --> ${formatVttTime(c.endSec)}\n${c.text}\n`
    )
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

export function buildAssContent(
  captions: ClipCaption[],
  playResX: number,
  playResY: number,
  style: CaptionStyleOption
): string {
  const fontSize = Math.max(
    24,
    Math.round(playResY * (playResY > playResX ? 0.032 : 0.044))
  );
  const marginV = Math.round(playResY * (playResY > playResX ? 0.14 : 0.08));
  const marginH = Math.round(playResX * 0.06);

  let primaryColour = '&H00FFFFFF';
  let backColour = '&H80000000';
  let outlineColour = '&H00000000';
  let borderStyle = 3;
  let outline = 8;
  let shadow = 0;
  let bold = -1;

  if (style === 'highlight') {
    primaryColour = '&H003CE6FF';
    backColour = '&HA00B0D11';
    outlineColour = '&H00000000';
    borderStyle = 1;
    outline = 4;
    shadow = 2;
  } else if (style === 'minimal') {
    primaryColour = '&H00F8FAFC';
    backColour = '&H00000000';
    outlineColour = '&H00000000';
    borderStyle = 1;
    outline = 3;
    shadow = 1;
    bold = 0;
  }

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,${fontSize},${primaryColour},&H000000FF,${outlineColour},${backColour},${bold},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},2,${marginH},${marginH},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events = captions.map((c) => {
    const cleanText = c.text.replace(/\r?\n/g, '\\N').replace(/[{}]/g, '');
    return `Dialogue: 0,${formatAssTime(c.startSec)},${formatAssTime(
      c.endSec
    )},Default,,0,0,0,,${cleanText}`;
  });

  return `${header}\n${events.join('\n')}\n`;
}

export async function renderViralClip(params: {
  inputPath: string;
  outputPath: string;
  workDir: string;
  clipId: string;
  startSec: number;
  endSec: number;
  aspectRatio: AspectRatioOption;
  burnCaptions: boolean;
  captionStyle: CaptionStyleOption;
  captions: ClipCaption[];
  metadata: VideoMetadata;
  onProgress?: (pct: number) => void;
}): Promise<{ srtPath: string; vttPath: string }> {
  const {
    inputPath,
    outputPath,
    workDir,
    clipId,
    startSec,
    endSec,
    aspectRatio,
    burnCaptions,
    captionStyle,
    captions,
    metadata,
    onProgress,
  } = params;

  fs.mkdirSync(workDir, { recursive: true });
  const maxDur = Math.max(1, metadata.durationSec || endSec);
  const safeStart = Math.max(0, Math.min(Math.max(0, maxDur - 0.8), startSec));
  const safeEnd = Math.max(safeStart + 0.5, Math.min(maxDur, endSec));
  const clipDuration = Math.max(0.5, safeEnd - safeStart);

  const srtPath = resolveSafePath(workDir, `${clipId}.srt`);
  const vttPath = resolveSafePath(workDir, `${clipId}.vtt`);
  const assPath = resolveSafePath(workDir, `${clipId}.ass`);

  fs.writeFileSync(srtPath, buildSrtContent(captions), 'utf8');
  fs.writeFileSync(vttPath, buildVttContent(captions), 'utf8');

  let outW = metadata.width - (metadata.width % 2);
  let outH = metadata.height - (metadata.height % 2);
  const filters: string[] = [];

  if (aspectRatio === '9:16') {
    outW = 1080;
    outH = 1920;
    filters.push(
      `crop='min(iw,ih*9/16)':'min(ih,iw*16/9)':'(iw-min(iw,ih*9/16))/2':'(ih-min(ih,iw*16/9))/2'`,
      `scale=1080:1920:flags=lanczos`
    );
  } else if (aspectRatio === '1:1') {
    outW = 1080;
    outH = 1080;
    filters.push(
      `crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(iw,ih))/2'`,
      `scale=1080:1080:flags=lanczos`
    );
  } else {
    filters.push(`scale=trunc(iw/2)*2:trunc(ih/2)*2`);
  }

  if (burnCaptions && captions.length > 0) {
    fs.writeFileSync(assPath, buildAssContent(captions, outW, outH, captionStyle), 'utf8');
    filters.push(`ass='${escapeFfmpegFilterPath(assPath)}'`);
  }

  const preSeek = Math.max(0, safeStart - 5);
  const fineOffset = safeStart - preSeek;

  const args = [
    '-y',
    '-ss',
    preSeek.toFixed(2),
    '-i',
    inputPath,
    '-ss',
    fineOffset.toFixed(2),
    '-t',
    clipDuration.toFixed(2),
    '-map',
    '0:v:0',
    '-vf',
    filters.join(','),
    '-c:v',
    'libx264',
    '-crf',
    '17',
    '-preset',
    'fast',
    '-pix_fmt',
    'yuv420p',
    ...(metadata.hasAudio ? ['-map', '0:a:0?', '-c:a', 'aac', '-b:a', '192k'] : ['-an']),
    '-movflags',
    '+faststart',
    outputPath,
  ];

  await runFfmpegWithProgress(args, clipDuration, onProgress);
  return { srtPath, vttPath };
}
