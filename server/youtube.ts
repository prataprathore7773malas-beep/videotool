import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { Innertube } from 'youtubei.js';
import { FFMPEG_BIN, resolveSafePath } from './videoProcessor.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'music.youtube.com',
]);

/**
 * Custom fetch with 128KB maxHeaderSize so Node undici's 16KB limit never throws
 * UND_ERR_HEADERS_OVERFLOW ("TypeError: fetch failed") on YouTube player responses.
 */
async function youtubeSafeFetch(
  input: string | URL | Request,
  init: RequestInit = {}
): Promise<Response> {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const parsedUrl = new URL(urlStr);
  const lib = parsedUrl.protocol === 'https:' ? https : http;

  const headers: Record<string, string> = {};
  if (typeof input === 'object' && 'headers' in input && input.headers) {
    input.headers.forEach((v, k) => {
      headers[k] = v;
    });
  }
  if (init.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      Object.assign(headers, init.headers);
    }
  }

  const method = init.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET');

  let bodyBuf: Buffer | null = null;
  if (init.body != null) {
    bodyBuf =
      typeof init.body === 'string'
        ? Buffer.from(init.body)
        : Buffer.isBuffer(init.body)
          ? init.body
          : Buffer.from(await new Response(init.body as BodyInit).arrayBuffer());
  } else if (typeof input === 'object' && 'body' in input && input.body) {
    bodyBuf = Buffer.from(await (input as Request).clone().arrayBuffer());
  }

  return new Promise<Response>((resolve, reject) => {
    const req = lib.request(
      parsedUrl,
      { method, headers, maxHeaderSize: 131072 },
      (res) => {
        const status = res.statusCode ?? 200;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          const nextUrl = new URL(res.headers.location, parsedUrl).toString();
          res.resume();
          resolve(
            youtubeSafeFetch(nextUrl, {
              method: status === 303 ? 'GET' : method,
              headers,
            })
          );
          return;
        }

        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else if (v !== undefined) {
              resHeaders.set(k, v);
            }
          }
          resolve(
            new Response(buf, {
              status,
              statusText: res.statusMessage,
              headers: resHeaders,
            })
          );
        });
      }
    );

    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function parseAndValidateYouTubeUrl(rawUrl: string): {
  videoId: string;
  normalizedUrl: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please enter a valid YouTube video URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http or https YouTube URLs are supported.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    throw new Error('URL must point to a valid youtube.com or youtu.be domain.');
  }

  let videoId = '';
  if (host === 'youtu.be') {
    videoId = parsed.pathname.replace(/^\//, '').split('/')[0] || '';
  } else if (parsed.pathname.startsWith('/shorts/')) {
    videoId = parsed.pathname.split('/')[2] || '';
  } else if (parsed.pathname.startsWith('/live/')) {
    videoId = parsed.pathname.split('/')[2] || '';
  } else {
    videoId = parsed.searchParams.get('v') || '';
  }

  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Could not extract a valid 11-character YouTube video ID from the URL.');
  }

  return {
    videoId,
    normalizedUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

async function fetchYouTubeOEmbedTitle(normalizedUrl: string, videoId: string): Promise<string> {
  try {
    const res = await youtubeSafeFetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(normalizedUrl)}&format=json`
    );
    if (res.ok) {
      const json = (await res.json()) as { title?: string };
      if (json.title) return json.title;
    }
  } catch {
    // Ignore oEmbed failure
  }
  return `YouTube Video (${videoId})`;
}

export async function downloadYouTubeVideo(params: {
  rawUrl: string;
  outDir: string;
  onStage?: (stage: string, pct: number) => void;
}): Promise<
  | { mode: 'file'; filePath: string; title: string; videoId: string }
  | { mode: 'gemini_url'; title: string; videoId: string; normalizedUrl: string }
> {
  const { rawUrl, outDir, onStage } = params;
  const { videoId, normalizedUrl } = parseAndValidateYouTubeUrl(rawUrl);

  fs.mkdirSync(outDir, { recursive: true });
  const finalOutputPath = resolveSafePath(outDir, `source_${videoId}.mp4`);

  onStage?.('Connecting to YouTube video...', 12);

  let title = await fetchYouTubeOEmbedTitle(normalizedUrl, videoId);

  try {
    const yt = await Innertube.create({
      retrieve_player: true,
      fetch: youtubeSafeFetch,
    });

    const clientProfiles: Array<undefined | 'ANDROID' | 'IOS' | 'TV'> = [
      undefined,
      'ANDROID',
      'IOS',
      'TV',
    ];

    for (const clientProfile of clientProfiles) {
      let info;
      try {
        info = clientProfile
          ? await yt.getInfo(videoId, { client: clientProfile })
          : await yt.getInfo(videoId);
      } catch {
        continue;
      }

      if (info.basic_info?.title) {
        title = info.basic_info.title;
      }

      const durationSec = info.basic_info?.duration ?? 0;
      if (durationSec > 4 * 3600) {
        throw new Error('Videos longer than 4 hours exceed processing limits.');
      }

      const hasFormats = Boolean(
        info.streaming_data?.formats?.length || info.streaming_data?.adaptive_formats?.length
      );
      if (!hasFormats) {
        continue;
      }

      onStage?.(`Downloading "${title}"...`, 30);

      try {
        const stream = await info.download({
          type: 'video+audio',
          quality: 'best',
          format: 'mp4',
        });

        await pipeline(
          Readable.fromWeb(stream as never),
          fs.createWriteStream(finalOutputPath)
        );

        if (fs.existsSync(finalOutputPath) && fs.statSync(finalOutputPath).size > 10000) {
          onStage?.('Finalizing imported video...', 92);
          return { mode: 'file', filePath: finalOutputPath, title, videoId };
        }
      } catch {
        // Try separate video + audio muxing
        const videoPath = resolveSafePath(outDir, `video_${videoId}.mp4`);
        const audioPath = resolveSafePath(outDir, `audio_${videoId}.m4a`);

        try {
          onStage?.('Downloading video track...', 45);
          const vStream = await info.download({
            type: 'video',
            quality: '720p',
            format: 'mp4',
          });
          await pipeline(Readable.fromWeb(vStream as never), fs.createWriteStream(videoPath));

          onStage?.('Downloading audio track...', 70);
          const aStream = await info.download({
            type: 'audio',
            quality: 'best',
            format: 'mp4',
          });
          await pipeline(Readable.fromWeb(aStream as never), fs.createWriteStream(audioPath));

          onStage?.('Muxing video and audio tracks...', 88);
          await execFileAsync(FFMPEG_BIN, [
            '-y',
            '-i',
            videoPath,
            '-i',
            audioPath,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            finalOutputPath,
          ]);

          if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath);
          if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);

          if (fs.existsSync(finalOutputPath) && fs.statSync(finalOutputPath).size > 10000) {
            return { mode: 'file', filePath: finalOutputPath, title, videoId };
          }
        } catch {
          if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath);
          if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
        }
      }
    }
  } catch (err) {
    // Re-throw explicit validation errors like >4 hours
    if (err instanceof Error && err.message.includes('4 hours')) {
      throw err;
    }
  }

  // Fallback: YouTube datacenter stream download blocked -> use direct Gemini YouTube analysis mode
  onStage?.('Prepared YouTube AI analysis stream...', 92);
  return {
    mode: 'gemini_url',
    title,
    videoId,
    normalizedUrl,
  };
}
