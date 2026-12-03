import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  ClipCaption,
  TranscriptSegment,
  VideoMetadata,
  WatermarkRegion,
} from './types.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your Settings > Secrets panel.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function formatGeminiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; code?: number; status?: string } };
    if (parsed?.error?.message) {
      return new Error(parsed.error.message);
    }
  } catch {
    // Keep raw message if not JSON
  }
  return err instanceof Error ? err : new Error(raw);
}

async function withRetry<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  options: { maxRetries?: number; timeoutMs?: number } = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const timeoutMs = options.timeoutMs ?? 45_000;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      });

      const result = await Promise.race([fn(controller.signal), timeoutPromise]);
      if (timer) clearTimeout(timer);
      return result;
    } catch (err) {
      if (timer) clearTimeout(timer);
      controller.abort();
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isPerDayQuota = msg.includes('per day') || msg.includes('free_tier_requests');
      const isTransient =
        !isPerDayQuota &&
        (msg.includes('429') ||
          msg.includes('503') ||
          msg.includes('500') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('timed out') ||
          msg.includes('AbortError') ||
          msg.includes('aborted') ||
          msg.includes('fetch failed') ||
          msg.includes('ECONNRESET') ||
          msg.includes('ETIMEDOUT') ||
          msg.includes('EAI_AGAIN') ||
          msg.includes('UND_ERR') ||
          msg.includes('RESOURCE_EXHAUSTED'));
      if (!isTransient || attempt === maxRetries) {
        throw formatGeminiError(err);
      }
      await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
    }
  }
  throw formatGeminiError(lastError);
}

async function generateWithFallback(
  ai: GoogleGenAI,
  buildRequest: (model: string, abortSignal: AbortSignal) => Parameters<GoogleGenAI['models']['generateContent']>[0],
  options: { maxRetries?: number; timeoutMs?: number } = {}
) {
  try {
    return await withRetry(
      (signal) => ai.models.generateContent(buildRequest('gemini-4-hydrogen', signal)),
      options
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const shouldTryLite =
      msg.includes('503') ||
      msg.includes('429') ||
      msg.includes('UNAVAILABLE') ||
      msg.includes('RESOURCE_EXHAUSTED') ||
      msg.includes('Quota exceeded') ||
      msg.includes('high demand') ||
      msg.includes('timed out');
    if (!shouldTryLite) {
      throw err;
    }
    return await withRetry(
      (signal) => {
        const req = buildRequest('gemini-3.1-flash-lite', signal);
        if (req.config && 'thinkingConfig' in req.config) {
          const { thinkingConfig: _tc, ...restConfig } = req.config as Record<string, unknown>;
          return ai.models.generateContent({ ...req, config: restConfig });
        }
        return ai.models.generateContent(req);
      },
      { maxRetries: 1, timeoutMs: options.timeoutMs ?? 45_000 }
    );
  }
}

export async function detectWatermarksFromFrames(
  frames: Array<{ timestamp: number; base64Jpeg: string }>,
  metadata: VideoMetadata
): Promise<{ summary: string; regions: WatermarkRegion[] }> {
  const ai = getAiClient();

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];

  parts.push({
    text: `You are an expert computer-vision video forensics system.
Analyze the following ${frames.length} chronological video frames from a ${metadata.width}x${metadata.height} video (duration ${metadata.durationSec.toFixed(2)}s).

Task: Detect ALL visible watermarks, logos, platform badges, or overlay stamps in the video, including:
- AI generation watermarks (such as the Gemini four-point sparkle/star watermark, Veo, Sora, Runway, Kling, Pika, Luma, Midjourney)
- Social/editor watermarks (TikTok bouncing username+logo, CapCut outro/corner mark, Instagram Reels, YouTube corner bug, InShot, Filmora)
- Stock footage watermarks (Shutterstock, Getty, iStock, Pond5, Adobe Stock)
- Both STATIC watermarks (staying in the same spot) and MOVING watermarks (drifting across screen or jumping between corners at different timestamps).

Coordinate system:
- Return normalized percentages (0 to 100) relative to the full frame width and height.
- xPct: left edge of bounding box (0 = left edge, 100 = right edge)
- yPct: top edge of bounding box (0 = top edge, 100 = bottom edge)
- widthPct: box width as percentage of frame width
- heightPct: box height as percentage of frame height
- Keep the bounding box tight around the actual watermark glyphs/glow (+1% margin) so background replacement stays seamless.
- Provide a keyframe entry for EVERY frame timestamp provided below. If a watermark is not visible in a specific frame, set visible=false for that timestamp.

Frame timestamps (seconds): ${frames.map((f) => f.timestamp.toFixed(2)).join(', ')}`,
  });

  for (const frame of frames) {
    parts.push({ text: `Frame at timestamp ${frame.timestamp.toFixed(2)}s:` });
    parts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: frame.base64Jpeg,
      },
    });
  }

  const response = await generateWithFallback(
    ai,
    (model, abortSignal) => ({
      model,
      contents: { parts },
      config: {
        abortSignal,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Be precise with bounding box coordinates. Only flag overlaid digital watermarks, platform logos, or AI generator stamps.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            watermarks: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  label: { type: Type.STRING },
                  watermarkType: { type: Type.STRING },
                  confidence: { type: Type.NUMBER },
                  keyframes: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        timestamp: { type: Type.NUMBER },
                        xPct: { type: Type.NUMBER },
                        yPct: { type: Type.NUMBER },
                        widthPct: { type: Type.NUMBER },
                        heightPct: { type: Type.NUMBER },
                        visible: { type: Type.BOOLEAN },
                      },
                      required: [
                        'timestamp',
                        'xPct',
                        'yPct',
                        'widthPct',
                        'heightPct',
                        'visible',
                      ],
                    },
                  },
                },
                required: ['label', 'watermarkType', 'confidence', 'keyframes'],
              },
            },
          },
          required: ['summary', 'watermarks'],
        },
      },
    }),
    { maxRetries: 2, timeoutMs: 45_000 }
  );

  const rawText = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawText) as {
    summary?: string;
    watermarks?: Array<{
      label: string;
      watermarkType: string;
      confidence: number;
      keyframes: Array<{
        timestamp: number;
        xPct: number;
        yPct: number;
        widthPct: number;
        heightPct: number;
        visible: boolean;
      }>;
    }>;
  };

  const regions: WatermarkRegion[] = (parsed.watermarks ?? [])
    .filter((w) => Array.isArray(w.keyframes) && w.keyframes.length > 0)
    .map((w, idx) => ({
      id: `wm_${Date.now()}_${idx}`,
      label: w.label || `Watermark ${idx + 1}`,
      watermarkType: w.watermarkType === 'moving' ? 'moving' : 'static',
      confidence: Math.max(0, Math.min(1, Number(w.confidence) || 0.85)),
      enabled: true,
      keyframes: w.keyframes
        .map((kf) => ({
          timestamp: Math.max(0, Number(kf.timestamp) || 0),
          xPct: Math.max(0, Math.min(96, Number(kf.xPct) || 0)),
          yPct: Math.max(0, Math.min(96, Number(kf.yPct) || 0)),
          widthPct: Math.max(2, Math.min(60, Number(kf.widthPct) || 8)),
          heightPct: Math.max(2, Math.min(60, Number(kf.heightPct) || 6)),
          visible: Boolean(kf.visible),
        }))
        .sort((a, b) => a.timestamp - b.timestamp),
    }));

  return {
    summary:
      parsed.summary ||
      (regions.length > 0
        ? `Detected ${regions.length} watermark region(s).`
        : 'No visible watermarks detected across sampled frames.'),
    regions,
  };
}

export async function transcribeAudioChunk(
  audioBase64: string,
  mimeType: string,
  chunkOffsetSec: number,
  chunkDurationSec: number
): Promise<TranscriptSegment[]> {
  const ai = getAiClient();

  const response = await generateWithFallback(
    ai,
    (model, abortSignal) => ({
      model,
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: audioBase64,
            },
          },
          {
            text: `Transcribe the spoken dialogue and major audio cues in this ${chunkDurationSec.toFixed(
              1
            )}-second audio segment.
Break the transcript into short, natural subtitle phrases (2 to 6 seconds long, ~4 to 10 words per segment) with accurate startSec and endSec timestamps relative to the start of THIS audio clip (0.0 to ${chunkDurationSec.toFixed(
              1
            )}).
If there is no speech, return an empty segments array.`,
          },
        ],
      },
      config: {
        abortSignal,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            segments: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  startSec: { type: Type.NUMBER },
                  endSec: { type: Type.NUMBER },
                  text: { type: Type.STRING },
                },
                required: ['startSec', 'endSec', 'text'],
              },
            },
          },
          required: ['segments'],
        },
      },
    }),
    { maxRetries: 2, timeoutMs: 45_000 }
  );

  const raw = (response.text ?? '{}').trim();
  const parsed = JSON.parse(raw) as {
    segments?: Array<{ startSec: number; endSec: number; text: string }>;
  };

  return (parsed.segments ?? [])
    .filter((s) => s.text && s.text.trim().length > 0)
    .map((s) => {
      const start = Math.max(0, Math.min(chunkDurationSec, Number(s.startSec) || 0));
      const end = Math.max(start + 0.4, Math.min(chunkDurationSec, Number(s.endSec) || start + 2));
      return {
        startSec: Number((chunkOffsetSec + start).toFixed(2)),
        endSec: Number((chunkOffsetSec + end).toFixed(2)),
        text: s.text.trim(),
      };
    });
}

function normalizeClipSuggestions(
  rawClips: Array<{
    title: string;
    hook: string;
    reason: string;
    category: string;
    viralityScore: number;
    startSec: number;
    endSec: number;
    captions: ClipCaption[];
  }>,
  durationSec: number,
  targetDurationSec: number,
  transcriptSegments: TranscriptSegment[]
) {
  return rawClips.map((c, idx) => {
    const startSec = Math.max(0, Math.min(Math.max(0, durationSec - 2), Number(c.startSec) || 0));
    const desiredEnd = Number(c.endSec) || startSec + targetDurationSec;
    const endSec = Math.max(
      startSec + 2,
      durationSec > 0 ? Math.min(durationSec, desiredEnd) : desiredEnd
    );
    const clipDur = endSec - startSec;

    let captions: ClipCaption[] = (c.captions ?? [])
      .filter((cap) => cap.text && cap.text.trim().length > 0)
      .map((cap) => {
        const s = Math.max(0, Math.min(clipDur - 0.3, Number(cap.startSec) || 0));
        const e = Math.max(s + 0.3, Math.min(clipDur, Number(cap.endSec) || s + 2));
        return {
          startSec: Number(s.toFixed(2)),
          endSec: Number(e.toFixed(2)),
          text: cap.text.trim(),
        };
      })
      .sort((a, b) => a.startSec - b.startSec);

    if (captions.length === 0 && transcriptSegments.length > 0) {
      captions = transcriptSegments
        .filter((seg) => seg.endSec > startSec && seg.startSec < endSec)
        .map((seg) => ({
          startSec: Number(Math.max(0, seg.startSec - startSec).toFixed(2)),
          endSec: Number(Math.min(clipDur, seg.endSec - startSec).toFixed(2)),
          text: seg.text,
        }));
    }

    return {
      id: `clip_${Date.now()}_${idx}`,
      title: c.title || `Highlight Clip ${idx + 1}`,
      hook: c.hook || '',
      reason: c.reason || 'High engagement segment identified across video analysis.',
      category: c.category || 'Engaging Moment',
      viralityScore: Math.max(60, Math.min(99, Math.round(Number(c.viralityScore) || 84))),
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      captions,
    };
  });
}

export async function identifyViralClips(params: {
  durationSec: number;
  transcriptSegments: TranscriptSegment[];
  storyboardFrames: Array<{ timestamp: number; base64Jpeg: string }>;
  targetDurationSec: number;
  clipCount: number;
  sourceTitle: string;
}) {
  const ai = getAiClient();
  const {
    durationSec,
    transcriptSegments,
    storyboardFrames,
    targetDurationSec,
    clipCount,
    sourceTitle,
  } = params;

  const actualCount = Math.max(
    1,
    Math.min(clipCount, Math.max(1, Math.floor(durationSec / Math.max(8, targetDurationSec * 0.5))))
  );

  const transcriptText =
    transcriptSegments.length > 0
      ? transcriptSegments
          .map(
            (seg) =>
              `[${seg.startSec.toFixed(1)}s - ${seg.endSec.toFixed(1)}s] ${seg.text}`
          )
          .join('\n')
      : 'No spoken dialogue detected; rely on visual storyboard cues across timestamps.';

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];

  parts.push({
    text: `Analyze this complete video ("${sourceTitle}", total duration: ${durationSec.toFixed(
      1
    )}s) and select the top ${actualCount} most engaging moments for short-form viral clips.

Requirements:
1. Target clip duration: ~${targetDurationSec}s each (between ${Math.max(
      4,
      Math.round(targetDurationSec * 0.8)
    )}s and ${Math.min(durationSec, Math.round(targetDurationSec * 1.2))}s, or remaining duration if video is shorter).
2. Cover the FULL video timeline without overlapping clips.
3. For each clip, generate crisp synchronized subtitle captions (4-8 words per line) aligned to the clip's LOCAL timeline starting from 0.0s up to (endSec - startSec)s.

TRANSCRIPT:
${transcriptText}`,
  });

  if (storyboardFrames.length > 0) {
    parts.push({
      text: `Visual Storyboard Frames across the ${durationSec.toFixed(1)}s video:`,
    });
    for (const f of storyboardFrames) {
      parts.push({ text: `t=${f.timestamp.toFixed(1)}s` });
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: f.base64Jpeg,
        },
      });
    }
  }

  const response = await generateWithFallback(
    ai,
    (model, abortSignal) => ({
      model,
      contents: { parts },
      config: {
        abortSignal,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Return strictly valid timestamps within [0, totalDuration]. Captions must use local timestamps starting from 0.0 up to clipDuration.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            clips: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  hook: { type: Type.STRING },
                  reason: { type: Type.STRING },
                  category: { type: Type.STRING },
                  viralityScore: { type: Type.INTEGER },
                  startSec: { type: Type.NUMBER },
                  endSec: { type: Type.NUMBER },
                  captions: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        startSec: { type: Type.NUMBER },
                        endSec: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                      },
                      required: ['startSec', 'endSec', 'text'],
                    },
                  },
                },
                required: [
                  'title',
                  'hook',
                  'reason',
                  'category',
                  'viralityScore',
                  'startSec',
                  'endSec',
                  'captions',
                ],
              },
            },
          },
          required: ['clips'],
        },
      },
    }),
    { maxRetries: 2, timeoutMs: 60_000 }
  );

  const raw = (response.text ?? '{}').trim();
  const parsed = JSON.parse(raw) as {
    clips?: Array<{
      title: string;
      hook: string;
      reason: string;
      category: string;
      viralityScore: number;
      startSec: number;
      endSec: number;
      captions: ClipCaption[];
    }>;
  };

  return normalizeClipSuggestions(
    parsed.clips ?? [],
    durationSec,
    targetDurationSec,
    transcriptSegments
  );
}

export async function identifyViralClipsFromYouTubeUrl(params: {
  youtubeUrl: string;
  targetDurationSec: number;
  clipCount: number;
  sourceTitle: string;
}) {
  const ai = getAiClient();
  const { youtubeUrl, targetDurationSec, clipCount, sourceTitle } = params;

  const response = await generateWithFallback(
    ai,
    (model, abortSignal) => ({
      model,
      contents: {
        parts: [
          {
            fileData: {
              fileUri: youtubeUrl,
            },
          },
          {
            text: `Analyze this complete YouTube video ("${sourceTitle}") and identify the top ${clipCount} most engaging moments with high viral potential.
Also estimate the total duration of the video in seconds (totalDurationSec).

Requirements:
1. Target clip duration: approximately ${targetDurationSec} seconds per clip.
2. Cover early, middle, and late sections of the video without overlapping clips.
3. For each clip, generate synchronized subtitle captions (4-8 words per line) matching the spoken words in that moment, using LOCAL timestamps starting from 0.0s up to (endSec - startSec)s.`,
          },
        ],
      },
      config: {
        abortSignal,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            totalDurationSec: { type: Type.NUMBER },
            clips: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  hook: { type: Type.STRING },
                  reason: { type: Type.STRING },
                  category: { type: Type.STRING },
                  viralityScore: { type: Type.INTEGER },
                  startSec: { type: Type.NUMBER },
                  endSec: { type: Type.NUMBER },
                  captions: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        startSec: { type: Type.NUMBER },
                        endSec: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                      },
                      required: ['startSec', 'endSec', 'text'],
                    },
                  },
                },
                required: [
                  'title',
                  'hook',
                  'reason',
                  'category',
                  'viralityScore',
                  'startSec',
                  'endSec',
                  'captions',
                ],
              },
            },
          },
          required: ['totalDurationSec', 'clips'],
        },
      },
    }),
    { maxRetries: 1, timeoutMs: 110_000 }
  );

  const raw = (response.text ?? '{}').trim();
  const parsed = JSON.parse(raw) as {
    totalDurationSec?: number;
    clips?: Array<{
      title: string;
      hook: string;
      reason: string;
      category: string;
      viralityScore: number;
      startSec: number;
      endSec: number;
      captions: ClipCaption[];
    }>;
  };

  const durationSec = Math.max(10, Number(parsed.totalDurationSec) || 600);
  const clips = normalizeClipSuggestions(
    parsed.clips ?? [],
    durationSec,
    targetDurationSec,
    []
  );

  return { durationSec, clips };
}
