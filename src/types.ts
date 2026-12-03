export interface VideoMetadata {
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
  bitrate: number;
  fileSizeBytes: number;
}

export interface WatermarkKeyframe {
  timestamp: number;
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  visible: boolean;
}

export interface WatermarkRegion {
  id: string;
  label: string;
  watermarkType: 'static' | 'moving';
  confidence: number;
  enabled: boolean;
  keyframes: WatermarkKeyframe[];
}

export interface SampleFrameItem {
  timestamp: number;
  url: string;
}

export interface TranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ClipCaption {
  startSec: number;
  endSec: number;
  text: string;
}

export type AspectRatioOption = 'original' | '9:16' | '1:1';
export type CaptionStyleOption = 'studio' | 'highlight' | 'minimal';

export interface ViralClipSuggestion {
  id: string;
  title: string;
  hook: string;
  reason: string;
  category: string;
  viralityScore: number;
  startSec: number;
  endSec: number;
  captions: ClipCaption[];
  renderedFile?: string;
  renderedAspectRatio?: AspectRatioOption;
  renderedWithCaptions?: boolean;
  renderedCaptionStyle?: CaptionStyleOption;
}

export interface ProjectRecord {
  id: string;
  title: string;
  sourceType: 'upload' | 'youtube';
  sourceUrl?: string;
  youtubeVideoId?: string;
  hasLocalMedia: boolean;
  originalFile: string;
  metadata: VideoMetadata;
  createdAt: number;
  watermarks: WatermarkRegion[];
  cleanedFile?: string;
  clips: ViralClipSuggestion[];
  transcriptSegments: TranscriptSegment[];
}

export interface JobRecord<T = unknown> {
  id: string;
  projectId: string;
  type: 'youtube_import' | 'watermark_detect' | 'watermark_remove' | 'viral_analyze' | 'clip_render';
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  stage: string;
  error?: string;
  result?: T;
  updatedAt: number;
}
