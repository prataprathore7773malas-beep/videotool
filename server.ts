import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { z } from 'zod';
import {
  detectWatermarksFromFrames,
  identifyViralClips,
  identifyViralClipsFromYouTubeUrl,
  transcribeAudioChunk,
} from './server/gemini.ts';
import type {
  AspectRatioOption,
  CaptionStyleOption,
  JobRecord,
  ProjectRecord,
  TranscriptSegment,
  WatermarkRegion,
} from './server/types.ts';
import {
  buildSrtContent,
  buildVttContent,
  extractAudioChunksForLongVideo,
  extractSampleFrames,
  probeVideo,
  removeWatermarks,
  renderViralClip,
  resolveSafePath,
} from './server/videoProcessor.ts';
import { downloadYouTubeVideo, parseAndValidateYouTubeUrl } from './server/youtube.ts';

const PORT = Number(process.env.PORT) || 3000;
const WORKSPACE_ROOT = path.resolve(process.cwd(), 'workspace-data');
fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });

const projectsMap = new Map<string, ProjectRecord>();
const jobs = new Map<string, JobRecord>();

function saveProject(project: ProjectRecord): void {
  projectsMap.set(project.id, project);
  try {
    const dir = resolveSafePath(WORKSPACE_ROOT, project.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(resolveSafePath(dir, 'project.json'), JSON.stringify(project), 'utf8');
  } catch {
    // Ignore disk persistence error if folder was removed
  }
}

function getProject(projectId: string): ProjectRecord | undefined {
  const cached = projectsMap.get(projectId);
  if (cached) return cached;
  try {
    const dir = resolveSafePath(WORKSPACE_ROOT, projectId);
    const metaPath = resolveSafePath(dir, 'project.json');
    if (fs.existsSync(metaPath)) {
      const loaded = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProjectRecord;
      projectsMap.set(projectId, loaded);
      return loaded;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const projects = {
  get: getProject,
  set: (_id: string, project: ProjectRecord) => saveProject(project),
};

function createJob(
  projectId: string,
  type: JobRecord['type'],
  stage: string
): JobRecord {
  const job: JobRecord = {
    id: `job_${crypto.randomBytes(6).toString('hex')}`,
    projectId,
    type,
    status: 'processing',
    progress: 2,
    stage,
    updatedAt: Date.now(),
  };
  jobs.set(job.id, job);
  return job;
}

function updateJob(jobId: string, patch: Partial<JobRecord>): void {
  const existing = jobs.get(jobId);
  if (!existing) return;
  jobs.set(jobId, {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  });
}

function sanitizeId(raw: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(raw)) {
    throw new Error('Invalid identifier');
  }
  return raw;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${rem
    .toString()
    .padStart(2, '0')}`;
}

const ALLOWED_VIDEO_EXTS = new Set([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.m4v',
]);

const uploadStorage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const projectId = `proj_${crypto.randomBytes(6).toString('hex')}`;
    (req as Request & { generatedProjectId?: string }).generatedProjectId = projectId;
    const dir = resolveSafePath(WORKSPACE_ROOT, projectId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_VIDEO_EXTS.has(ext) ? ext : '.mp4';
    cb(null, `original${safeExt}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: {
    fileSize: 2 * 1024 * 1024 * 1024, // 2GB limit for long-form 1hr+ videos
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const isVideoMime = file.mimetype.startsWith('video/');
    if (isVideoMime || ALLOWED_VIDEO_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file format. Please upload an MP4, MOV, WebM, or MKV video.'));
    }
  },
});

const KeyframeSchema = z.object({
  timestamp: z.number().min(0),
  xPct: z.number().min(0).max(100),
  yPct: z.number().min(0).max(100),
  widthPct: z.number().min(0.5).max(100),
  heightPct: z.number().min(0.5).max(100),
  visible: z.boolean(),
});

const WatermarkRegionSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  watermarkType: z.enum(['static', 'moving']),
  confidence: z.number().min(0).max(1),
  enabled: z.boolean(),
  keyframes: z.array(KeyframeSchema).min(1),
});

const CaptionSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  text: z.string().min(1).max(400),
});

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // 1. Upload local video file
  app.post('/api/projects/upload', (req: Request, res: Response) => {
    upload.single('video')(req, res, async (err: unknown) => {
      if (err) {
        const message = err instanceof Error ? err.message : 'Upload failed.';
        res.status(400).json({ error: message });
        return;
      }

      const file = req.file;
      const projectId = (req as Request & { generatedProjectId?: string }).generatedProjectId;
      if (!file || !projectId) {
        res.status(400).json({ error: 'No video file was received.' });
        return;
      }

      try {
        const metadata = await probeVideo(file.path);
        const rawName = path.parse(file.originalname).name || 'Uploaded Video';
        const project: ProjectRecord = {
          id: projectId,
          title: rawName.slice(0, 120),
          sourceType: 'upload',
          hasLocalMedia: true,
          originalFile: file.filename,
          metadata,
          createdAt: Date.now(),
          watermarks: [],
          clips: [],
          transcriptSegments: [],
        };
        projects.set(projectId, project);
        res.json({ project });
      } catch (probeErr) {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        fs.rmSync(projectDir, { recursive: true, force: true });
        const message =
          probeErr instanceof Error
            ? probeErr.message
            : 'Unable to read video metadata.';
        res.status(400).json({ error: message });
      }
    });
  });

  // Attach local MP4/MOV file to an existing YouTube project for MP4 clip export
  app.post('/api/projects/:projectId/attach-video', (req: Request, res: Response) => {
    let projectId: string;
    try {
      projectId = sanitizeId(String(req.params.projectId));
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const existing = projects.get(projectId);
    if (!existing) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    upload.single('video')(req, res, async (err: unknown) => {
      if (err) {
        const message = err instanceof Error ? err.message : 'Upload failed.';
        res.status(400).json({ error: message });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No video file was received.' });
        return;
      }

      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        fs.mkdirSync(projectDir, { recursive: true });
        const targetPath = resolveSafePath(projectDir, file.filename);
        fs.renameSync(file.path, targetPath);
        const tempDir = path.dirname(file.path);
        if (tempDir !== projectDir && fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }

        const metadata = await probeVideo(targetPath);
        existing.originalFile = file.filename;
        existing.hasLocalMedia = true;
        existing.metadata = metadata;
        projects.set(projectId, existing);
        res.json({ project: existing });
      } catch (probeErr) {
        const message =
          probeErr instanceof Error ? probeErr.message : 'Unable to process attached video.';
        res.status(400).json({ error: message });
      }
    });
  });

  // 2. Import YouTube video link
  app.post('/api/projects/youtube', async (req: Request, res: Response) => {
    const schema = z.object({
      url: z.string().min(5).max(500),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please provide a valid YouTube link.' });
      return;
    }

    try {
      const { normalizedUrl, videoId } = parseAndValidateYouTubeUrl(parsed.data.url);
      const projectId = `proj_${crypto.randomBytes(6).toString('hex')}`;
      const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
      fs.mkdirSync(projectDir, { recursive: true });

      const job = createJob(projectId, 'youtube_import', 'Validating YouTube video URL...');
      res.json({ jobId: job.id, projectId });

      (async () => {
        try {
          const downloaded = await downloadYouTubeVideo({
            rawUrl: normalizedUrl,
            outDir: projectDir,
            onStage: (stage, pct) => updateJob(job.id, { stage, progress: pct }),
          });

          if (downloaded.mode === 'file') {
            updateJob(job.id, { stage: 'Inspecting imported video streams...', progress: 94 });
            const metadata = await probeVideo(downloaded.filePath);
            const fileName = path.basename(downloaded.filePath);

            const project: ProjectRecord = {
              id: projectId,
              title: downloaded.title,
              sourceType: 'youtube',
              sourceUrl: normalizedUrl,
              youtubeVideoId: videoId,
              hasLocalMedia: true,
              originalFile: fileName,
              metadata,
              createdAt: Date.now(),
              watermarks: [],
              clips: [],
              transcriptSegments: [],
            };
            projects.set(projectId, project);
            updateJob(job.id, {
              status: 'completed',
              progress: 100,
              stage: 'Video ready for processing',
              result: { project },
            });
          } else {
            const project: ProjectRecord = {
              id: projectId,
              title: downloaded.title,
              sourceType: 'youtube',
              sourceUrl: normalizedUrl,
              youtubeVideoId: videoId,
              hasLocalMedia: false,
              originalFile: '',
              metadata: {
                width: 1280,
                height: 720,
                durationSec: 600,
                fps: 30,
                videoCodec: 'h264',
                audioCodec: 'aac',
                hasAudio: true,
                bitrate: 0,
                fileSizeBytes: 0,
              },
              createdAt: Date.now(),
              watermarks: [],
              clips: [],
              transcriptSegments: [],
            };
            projects.set(projectId, project);
            updateJob(job.id, {
              status: 'completed',
              progress: 100,
              stage: 'YouTube video ready for AI clip & caption analysis',
              result: { project },
            });
          }
        } catch (err) {
          fs.rmSync(projectDir, { recursive: true, force: true });
          const message = err instanceof Error ? err.message : 'YouTube import failed.';
          updateJob(job.id, {
            status: 'failed',
            progress: 0,
            stage: 'Import failed',
            error: message,
          });
        }
      })();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid YouTube URL.';
      res.status(400).json({ error: message });
    }
  });

  // 3. Get project state
  app.get('/api/projects/:projectId', (req: Request, res: Response) => {
    try {
      const projectId = sanitizeId(String(req.params.projectId));
      const project = projects.get(projectId);
      if (!project) {
        res.status(404).json({ error: 'Project not found.' });
        return;
      }
      res.json({ project });
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
    }
  });

  // 4. Detect static & moving watermarks via Gemini Vision
  app.post('/api/watermark/detect', (req: Request, res: Response) => {
    const schema = z.object({
      projectId: z.string(),
      sampleCount: z.number().int().min(4).max(16).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid detection parameters.' });
      return;
    }

    let projectId: string;
    try {
      projectId = sanitizeId(parsed.data.projectId);
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const project = projects.get(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (!project.hasLocalMedia) {
      res.status(400).json({ error: 'Upload or attach a video file to run watermark detection.' });
      return;
    }

    const job = createJob(
      projectId,
      'watermark_detect',
      'Sampling video frames across timeline...'
    );
    res.json({ jobId: job.id });

    (async () => {
      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        const inputPath = resolveSafePath(projectDir, project.originalFile);
        const framesDir = resolveSafePath(projectDir, 'detect_frames');
        fs.rmSync(framesDir, { recursive: true, force: true });

        const count =
          parsed.data.sampleCount ??
          (project.metadata.durationSec > 25 ? 10 : 8);

        updateJob(job.id, {
          progress: 20,
          stage: `Extracting ${count} frames to inspect static and moving positions...`,
        });

        const frames = await extractSampleFrames(
          inputPath,
          project.metadata.durationSec,
          count,
          framesDir,
          960
        );

        updateJob(job.id, {
          progress: 55,
          stage: 'Scanning frames with Gemini Vision for watermarks...',
        });

        const detection = await detectWatermarksFromFrames(
          frames.map((f) => ({ timestamp: f.timestamp, base64Jpeg: f.base64Jpeg })),
          project.metadata
        );

        project.watermarks = detection.regions;
        projects.set(projectId, project);

        const sampleFrameUrls = frames.map((f) => ({
          timestamp: f.timestamp,
          url: `/api/media/${projectId}/detect_frames/${path.basename(f.filePath)}`,
        }));

        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          stage: detection.summary,
          result: {
            summary: detection.summary,
            regions: detection.regions,
            sampleFrames: sampleFrameUrls,
          },
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Watermark detection failed.';
        updateJob(job.id, {
          status: 'failed',
          progress: 0,
          stage: 'Detection failed',
          error: message,
        });
      }
    })();
  });

  // 5. Remove static & moving watermarks via FFmpeg
  app.post('/api/watermark/process', (req: Request, res: Response) => {
    const schema = z.object({
      projectId: z.string(),
      regions: z.array(WatermarkRegionSchema).min(1),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid watermark regions payload.' });
      return;
    }

    let projectId: string;
    try {
      projectId = sanitizeId(parsed.data.projectId);
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const project = projects.get(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (!project.hasLocalMedia) {
      res.status(400).json({ error: 'Upload or attach a video file to remove watermarks.' });
      return;
    }

    const regions: WatermarkRegion[] = parsed.data.regions;
    project.watermarks = regions;

    const job = createJob(
      projectId,
      'watermark_remove',
      'Preparing high-quality watermark removal pass...'
    );
    res.json({ jobId: job.id });

    (async () => {
      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        const inputPath = resolveSafePath(projectDir, project.originalFile);
        const outputFile = `cleaned_${Date.now()}.mp4`;
        const outputPath = resolveSafePath(projectDir, outputFile);
        const workDir = resolveSafePath(projectDir, 'wm_work');

        await removeWatermarks({
          inputPath,
          outputPath,
          workDir,
          metadata: project.metadata,
          regions,
          onProgress: (pct) => {
            updateJob(job.id, {
              progress: Math.max(5, Math.min(98, pct)),
              stage: `Removing watermarks & preserving original quality (${pct}%)...`,
            });
          },
        });

        project.cleanedFile = outputFile;
        projects.set(projectId, project);

        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          stage: 'Watermark removal complete',
          result: {
            cleanedFile: outputFile,
            downloadUrl: `/api/media/${projectId}/${outputFile}?download=1`,
            streamUrl: `/api/media/${projectId}/${outputFile}`,
          },
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Watermark removal failed.';
        updateJob(job.id, {
          status: 'failed',
          progress: 0,
          stage: 'Processing failed',
          error: message,
        });
      }
    })();
  });

  // 6. Analyze entire video (including 1hr+ videos) for viral moments, captions, & optional auto-render
  app.post('/api/clips/analyze', (req: Request, res: Response) => {
    const schema = z.object({
      projectId: z.string(),
      targetDurationSec: z.number().min(5).max(300),
      clipCount: z.number().int().min(1).max(10).default(4),
      autoRender: z.boolean().default(true),
      aspectRatio: z.enum(['original', '9:16', '1:1']).default('9:16'),
      burnCaptions: z.boolean().default(true),
      captionStyle: z.enum(['studio', 'highlight', 'minimal']).default('studio'),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid clip analysis settings.' });
      return;
    }

    let projectId: string;
    try {
      projectId = sanitizeId(parsed.data.projectId);
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const project = projects.get(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    const job = createJob(
      projectId,
      'viral_analyze',
      'Preparing full-timeline video & audio analysis...'
    );
    res.json({ jobId: job.id });

    (async () => {
      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        let clips = project.clips;

        if (!project.hasLocalMedia && project.sourceUrl) {
          updateJob(job.id, {
            progress: 25,
            stage: 'Analyzing YouTube video with Gemini AI for viral moments & captions...',
          });

          const ytResult = await identifyViralClipsFromYouTubeUrl({
            youtubeUrl: project.sourceUrl,
            targetDurationSec: parsed.data.targetDurationSec,
            clipCount: parsed.data.clipCount,
            sourceTitle: project.title,
          });

          project.metadata.durationSec = ytResult.durationSec;
          clips = ytResult.clips;
          project.clips = clips;
          projects.set(projectId, project);

          updateJob(job.id, {
            status: 'completed',
            progress: 100,
            stage: `Found ${clips.length} viral moments with synchronized AI captions`,
            result: {
              clips,
              durationSec: ytResult.durationSec,
              transcriptCount: clips.reduce((acc, c) => acc + c.captions.length, 0),
            },
          });
          return;
        }

        const inputPath = resolveSafePath(projectDir, project.originalFile);
        const audioDir = resolveSafePath(projectDir, 'audio_chunks');
        const storyboardDir = resolveSafePath(projectDir, 'storyboard');
        const subsDir = resolveSafePath(projectDir, 'subtitles');
        fs.mkdirSync(subsDir, { recursive: true });

        let transcriptSegments: TranscriptSegment[] = project.transcriptSegments;

        if (project.metadata.hasAudio && transcriptSegments.length === 0) {
          updateJob(job.id, {
            progress: 8,
            stage: 'Extracting compressed audio tracks across full timeline...',
          });

          const chunks = await extractAudioChunksForLongVideo(inputPath, audioDir);
          const allSegments: TranscriptSegment[] = [];

          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i];
            const pct = 12 + Math.round(((i + 0.5) / Math.max(1, chunks.length)) * 38);
            updateJob(job.id, {
              progress: pct,
              stage: `Transcribing audio segment ${i + 1} of ${chunks.length} (${formatClock(
                c.offsetSec
              )} – ${formatClock(c.offsetSec + c.durationSec)})...`,
            });

            const audioB64 = fs.readFileSync(c.filePath).toString('base64');
            const chunkSegments = await transcribeAudioChunk(
              audioB64,
              'audio/mp3',
              c.offsetSec,
              c.durationSec
            );
            allSegments.push(...chunkSegments);
          }

          transcriptSegments = allSegments;
          project.transcriptSegments = allSegments;
        }

        updateJob(job.id, {
          progress: 54,
          stage: 'Sampling visual storyboard frames across full video duration...',
        });

        const storyboardCount =
          project.metadata.durationSec > 1800
            ? 10
            : project.metadata.durationSec > 300
              ? 8
              : 6;

        const storyboardFrames = await extractSampleFrames(
          inputPath,
          project.metadata.durationSec,
          storyboardCount,
          storyboardDir,
          480
        );

        updateJob(job.id, {
          progress: 68,
          stage: 'Identifying highest-potential viral moments and syncing captions...',
        });

        clips = await identifyViralClips({
          durationSec: project.metadata.durationSec,
          transcriptSegments,
          storyboardFrames: storyboardFrames.map((f) => ({
            timestamp: f.timestamp,
            base64Jpeg: f.base64Jpeg,
          })),
          targetDurationSec: parsed.data.targetDurationSec,
          clipCount: parsed.data.clipCount,
          sourceTitle: project.title,
        });

        if (parsed.data.autoRender && clips.length > 0) {
          const clipsDir = resolveSafePath(projectDir, 'clips');
          fs.mkdirSync(clipsDir, { recursive: true });
          const total = clips.length;

          for (let i = 0; i < total; i++) {
            const clip = clips[i];
            const outFileName = `${clip.id}_${Date.now()}.mp4`;
            const outputPath = resolveSafePath(clipsDir, outFileName);

            await renderViralClip({
              inputPath,
              outputPath,
              workDir: subsDir,
              clipId: clip.id,
              startSec: clip.startSec,
              endSec: clip.endSec,
              aspectRatio: parsed.data.aspectRatio as AspectRatioOption,
              burnCaptions: parsed.data.burnCaptions,
              captionStyle: parsed.data.captionStyle as CaptionStyleOption,
              captions: clip.captions,
              metadata: project.metadata,
              onProgress: (clipPct) => {
                const overall = 72 + Math.round(((i + clipPct / 100) / total) * 26);
                updateJob(job.id, {
                  progress: Math.min(98, overall),
                  stage: `Rendering clip ${i + 1} of ${total}: "${clip.title}" (${clipPct}%)...`,
                });
              },
            });

            clip.renderedFile = `clips/${outFileName}`;
            clip.renderedAspectRatio = parsed.data.aspectRatio;
            clip.renderedWithCaptions = parsed.data.burnCaptions;
            clip.renderedCaptionStyle = parsed.data.captionStyle as CaptionStyleOption;
          }
        }

        project.clips = clips;
        projects.set(projectId, project);

        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          stage: parsed.data.autoRender
            ? `Generated ${clips.length} downloadable viral clips`
            : `Identified ${clips.length} viral clip moments with synchronized captions`,
          result: {
            clips,
            transcriptCount: transcriptSegments.length,
          },
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Viral clip analysis failed.';
        updateJob(job.id, {
          status: 'failed',
          progress: 0,
          stage: 'Analysis failed',
          error: message,
        });
      }
    })();
  });

  // 7. Update individual clip boundaries or captions before rendering
  app.patch('/api/clips/:projectId/:clipId', (req: Request, res: Response) => {
    const schema = z.object({
      title: z.string().min(1).max(160).optional(),
      startSec: z.number().min(0).optional(),
      endSec: z.number().min(1).optional(),
      captions: z.array(CaptionSchema).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid clip update payload.' });
      return;
    }

    try {
      const projectId = sanitizeId(String(req.params.projectId));
      const clipId = sanitizeId(String(req.params.clipId));
      const project = projects.get(projectId);
      if (!project) {
        res.status(404).json({ error: 'Project not found.' });
        return;
      }
      const clip = project.clips.find((c) => c.id === clipId);
      if (!clip) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }

      if (parsed.data.title !== undefined) clip.title = parsed.data.title;
      if (parsed.data.startSec !== undefined) clip.startSec = parsed.data.startSec;
      if (parsed.data.endSec !== undefined) {
        clip.endSec = Math.max(clip.startSec + 2, parsed.data.endSec);
      }
      if (parsed.data.captions !== undefined) clip.captions = parsed.data.captions;

      if (
        parsed.data.startSec !== undefined ||
        parsed.data.endSec !== undefined ||
        parsed.data.captions !== undefined
      ) {
        clip.renderedFile = undefined;
      }

      projects.set(projectId, project);
      res.json({ clip });
    } catch {
      res.status(400).json({ error: 'Invalid identifiers.' });
    }
  });

  // 8. Render individual viral clip (with optional burned-in synchronized captions & aspect ratio)
  app.post('/api/clips/render', (req: Request, res: Response) => {
    const schema = z.object({
      projectId: z.string(),
      clipId: z.string(),
      aspectRatio: z.enum(['original', '9:16', '1:1']).default('9:16'),
      burnCaptions: z.boolean().default(true),
      captionStyle: z.enum(['studio', 'highlight', 'minimal']).default('studio'),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid clip render options.' });
      return;
    }

    let projectId: string;
    let clipId: string;
    try {
      projectId = sanitizeId(parsed.data.projectId);
      clipId = sanitizeId(parsed.data.clipId);
    } catch {
      res.status(400).json({ error: 'Invalid project or clip ID.' });
      return;
    }

    const project = projects.get(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (!project.hasLocalMedia && !project.sourceUrl) {
      res.status(400).json({ error: 'Attach a local MP4/MOV video file to export rendered MP4 clips.' });
      return;
    }

    const clip = project.clips.find((c) => c.id === clipId);
    if (!clip) {
      res.status(404).json({ error: 'Clip not found.' });
      return;
    }

    const job = createJob(
      projectId,
      'clip_render',
      `Preparing "${clip.title}"...`
    );
    res.json({ jobId: job.id });

    (async () => {
      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        fs.mkdirSync(projectDir, { recursive: true });

        if (!project.hasLocalMedia && project.sourceUrl) {
          updateJob(job.id, {
            progress: 8,
            stage: 'Fetching YouTube source video for trimming...',
          });
          const downloaded = await downloadYouTubeVideo({
            rawUrl: project.sourceUrl,
            outDir: projectDir,
            onStage: (stage, pct) => {
              updateJob(job.id, {
                progress: Math.max(8, Math.min(45, Math.round(8 + pct * 0.37))),
                stage,
              });
            },
          });

          if (downloaded.mode !== 'file') {
            throw new Error(
              'YouTube blocked automated stream download from this server IP. Use "Attach Video File for MP4 Export" above once to download trimmed MP4 clips.'
            );
          }

          const metadata = await probeVideo(downloaded.filePath);
          project.originalFile = path.basename(downloaded.filePath);
          project.hasLocalMedia = true;
          project.metadata = metadata;
          projects.set(projectId, project);
        }

        const inputPath = resolveSafePath(projectDir, project.originalFile);
        const clipsDir = resolveSafePath(projectDir, 'clips');
        fs.mkdirSync(clipsDir, { recursive: true });

        const outFileName = `${clip.id}_${Date.now()}.mp4`;
        const outputPath = resolveSafePath(clipsDir, outFileName);
        const subsWorkDir = resolveSafePath(projectDir, 'subtitles');

        await renderViralClip({
          inputPath,
          outputPath,
          workDir: subsWorkDir,
          clipId: clip.id,
          startSec: clip.startSec,
          endSec: clip.endSec,
          aspectRatio: parsed.data.aspectRatio as AspectRatioOption,
          burnCaptions: parsed.data.burnCaptions,
          captionStyle: parsed.data.captionStyle as CaptionStyleOption,
          captions: clip.captions,
          metadata: project.metadata,
          onProgress: (pct) => {
            updateJob(job.id, {
              progress: Math.max(10, Math.min(98, pct)),
              stage: `Trimming & encoding clip "${clip.title}" (${pct}%)...`,
            });
          },
        });

        clip.renderedFile = `clips/${outFileName}`;
        clip.renderedAspectRatio = parsed.data.aspectRatio;
        clip.renderedWithCaptions = parsed.data.burnCaptions;
        clip.renderedCaptionStyle = parsed.data.captionStyle as CaptionStyleOption;
        projects.set(projectId, project);

        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          stage: `Clip "${clip.title}" ready to download`,
          result: {
            clip,
            project,
            streamUrl: `/api/media/${projectId}/clips/${outFileName}`,
            downloadUrl: `/api/media/${projectId}/clips/${outFileName}?download=1`,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Clip render failed.';
        updateJob(job.id, {
          status: 'failed',
          progress: 0,
          stage: 'Render failed',
          error: message,
        });
      }
    })();
  });

  // 9. Batch render all clips in project
  app.post('/api/clips/render-all', (req: Request, res: Response) => {
    const schema = z.object({
      projectId: z.string(),
      aspectRatio: z.enum(['original', '9:16', '1:1']).default('9:16'),
      burnCaptions: z.boolean().default(true),
      captionStyle: z.enum(['studio', 'highlight', 'minimal']).default('studio'),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid batch render options.' });
      return;
    }

    let projectId: string;
    try {
      projectId = sanitizeId(parsed.data.projectId);
    } catch {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const project = projects.get(projectId);
    if (!project || project.clips.length === 0) {
      res.status(404).json({ error: 'No clips available to render.' });
      return;
    }
    if (!project.hasLocalMedia) {
      res.status(400).json({ error: 'Attach a local MP4/MOV video file to export rendered MP4 clips.' });
      return;
    }

    const job = createJob(
      projectId,
      'clip_render',
      `Rendering ${project.clips.length} clips...`
    );
    res.json({ jobId: job.id });

    (async () => {
      try {
        const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
        const inputPath = resolveSafePath(projectDir, project.originalFile);
        const clipsDir = resolveSafePath(projectDir, 'clips');
        fs.mkdirSync(clipsDir, { recursive: true });
        const subsWorkDir = resolveSafePath(projectDir, 'subtitles');

        const total = project.clips.length;
        for (let i = 0; i < total; i++) {
          const clip = project.clips[i];
          const outFileName = `${clip.id}_${Date.now()}.mp4`;
          const outputPath = resolveSafePath(clipsDir, outFileName);

          await renderViralClip({
            inputPath,
            outputPath,
            workDir: subsWorkDir,
            clipId: clip.id,
            startSec: clip.startSec,
            endSec: clip.endSec,
            aspectRatio: parsed.data.aspectRatio as AspectRatioOption,
            burnCaptions: parsed.data.burnCaptions,
            captionStyle: parsed.data.captionStyle as CaptionStyleOption,
            captions: clip.captions,
            metadata: project.metadata,
            onProgress: (clipPct) => {
              const overall = Math.round(((i + clipPct / 100) / total) * 98);
              updateJob(job.id, {
                progress: Math.max(2, overall),
                stage: `Rendering clip ${i + 1} of ${total}: "${clip.title}" (${clipPct}%)...`,
              });
            },
          });

          clip.renderedFile = `clips/${outFileName}`;
          clip.renderedAspectRatio = parsed.data.aspectRatio;
          clip.renderedWithCaptions = parsed.data.burnCaptions;
          clip.renderedCaptionStyle = parsed.data.captionStyle as CaptionStyleOption;
        }

        projects.set(projectId, project);
        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          stage: `All ${total} clips rendered and ready to download`,
          result: { clips: project.clips },
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Batch clip render failed.';
        updateJob(job.id, {
          status: 'failed',
          progress: 0,
          stage: 'Batch render failed',
          error: message,
        });
      }
    })();
  });

  // 10. Poll job status
  app.get('/api/jobs/:jobId', (req: Request, res: Response) => {
    try {
      const jobId = sanitizeId(String(req.params.jobId));
      const job = jobs.get(jobId);
      if (!job) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      res.json({ job });
    } catch {
      res.status(400).json({ error: 'Invalid job ID.' });
    }
  });

  // 11. Dynamic WebVTT / SRT subtitle track endpoint
  app.get('/api/clips/:projectId/:clipId/subtitles.:ext', (req: Request, res: Response) => {
    try {
      const projectId = sanitizeId(String(req.params.projectId));
      const clipId = sanitizeId(String(req.params.clipId));
      const ext = String(req.params.ext).toLowerCase();
      const project = projects.get(projectId);
      const clip = project?.clips.find((c) => c.id === clipId);
      if (!clip) {
        res.status(404).send('Subtitle track not found');
        return;
      }

      if (ext === 'vtt') {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(buildVttContent(clip.captions));
      } else if (ext === 'srt') {
        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${clipId}.srt"`
        );
        res.send(buildSrtContent(clip.captions));
      } else {
        res.status(400).send('Unsupported subtitle format');
      }
    } catch {
      res.status(400).send('Invalid request');
    }
  });

  // 12. Secure Range-supporting media streaming & download endpoint
  app.get('/api/media/:projectId/*', (req: Request, res: Response) => {
    try {
      const projectId = sanitizeId(String(req.params.projectId));
      const relPath = String(req.params[0] || '');
      if (!relPath || relPath.includes('..')) {
        res.status(400).json({ error: 'Invalid media path.' });
        return;
      }

      const projectDir = resolveSafePath(WORKSPACE_ROOT, projectId);
      const fullPath = resolveSafePath(projectDir, relPath);

      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        res.status(404).json({ error: 'Media file not found.' });
        return;
      }

      const stat = fs.statSync(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska',
        '.m4v': 'video/mp4',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.srt': 'application/x-subrip',
        '.vtt': 'text/vtt',
      };
      const contentType = mimeMap[ext] || 'application/octet-stream';

      if (req.query.download === '1') {
        const requestedName =
          typeof req.query.filename === 'string'
            ? path.basename(req.query.filename).replace(/[^a-zA-Z0-9._-]/g, '_')
            : '';
        const baseFallback = path.basename(fullPath);
        const safeBase =
          requestedName && requestedName.length >= 3 && requestedName.length <= 120
            ? requestedName.endsWith(ext)
              ? requestedName
              : `${path.parse(requestedName).name}${ext}`
            : baseFallback;
        res.setHeader('Content-Disposition', `attachment; filename="${safeBase}"`);
        res.setHeader('Cache-Control', 'no-store');
      }

      const range = req.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
        if (
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          start < 0 ||
          end >= stat.size ||
          start > end
        ) {
          res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
          return;
        }
        const chunkSize = end - start + 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Type': contentType,
        });
        fs.createReadStream(fullPath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Length': stat.size,
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
        });
        fs.createReadStream(fullPath).pipe(res);
      }
    } catch {
      res.status(400).json({ error: 'Invalid media request.' });
    }
  });

  // Vite dev middleware or production static build
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`FrameCut Studio listening on http://localhost:${PORT}`);
  });
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 120000;
}

startServer().catch((err) => {
  console.error('Failed to start FrameCut Studio server:', err);
  process.exit(1);
});
