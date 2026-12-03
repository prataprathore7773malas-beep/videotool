import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Scissors,
  Captions,
  Download,
  Play,
  Sparkles,
  Check,
  AlertCircle,
  Save,
  Layers,
  Upload,
  Loader2,
} from 'lucide-react';
import type {
  AspectRatioOption,
  CaptionStyleOption,
  ClipCaption,
  JobRecord,
  ProjectRecord,
  ViralClipSuggestion,
} from '../types';
import { formatTimecode, pollJobUntilDone } from '../utils/format';

interface ViralClipsStudioProps {
  project: ProjectRecord;
  onProjectUpdated: (updated: ProjectRecord) => void;
}

export const ViralClipsStudio: React.FC<ViralClipsStudioProps> = ({
  project,
  onProjectUpdated,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const attachFileRef = useRef<HTMLInputElement | null>(null);

  const [durationPreset, setDurationPreset] = useState<'30' | '60' | '90' | 'custom'>(
    '60'
  );
  const [customDurationSec, setCustomDurationSec] = useState<number>(45);
  const [clipCount, setClipCount] = useState<number>(4);

  const [aspectRatio, setAspectRatio] = useState<AspectRatioOption>('9:16');
  const [burnCaptions, setBurnCaptions] = useState<boolean>(true);
  const [captionStyle, setCaptionStyle] = useState<CaptionStyleOption>('studio');

  const [clips, setClips] = useState<ViralClipSuggestion[]>(project.clips);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(
    project.clips[0]?.id ?? null
  );
  const [previewMode, setPreviewMode] = useState<'source' | 'rendered'>('source');
  const [localTimeSec, setLocalTimeSec] = useState<number>(0);

  const [editStart, setEditStart] = useState<number>(0);
  const [editEnd, setEditEnd] = useState<number>(60);
  const [editCaptions, setEditCaptions] = useState<ClipCaption[]>([]);
  const [editsDirty, setEditsDirty] = useState(false);

  const pendingAttachClipRef = useRef<{ clip: ViralClipSuggestion; index: number } | null>(null);

  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [clipDownloads, setClipDownloads] = useState<
    Record<string, { progress: number; stage: string; completed?: boolean; error?: string }>
  >({});
  const [attachProgress, setAttachProgress] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setClips(project.clips);
    setSelectedClipId(project.clips[0]?.id ?? null);
    setClipDownloads({});
  }, [project.id]);

  const selectedClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) ?? null,
    [clips, selectedClipId]
  );

  useEffect(() => {
    if (!selectedClip) return;
    setEditStart(selectedClip.startSec);
    setEditEnd(selectedClip.endSec);
    setEditCaptions(selectedClip.captions);
    setEditsDirty(false);
    setPreviewMode(selectedClip.renderedFile ? 'rendered' : 'source');
    setLocalTimeSec(0);
  }, [selectedClipId, selectedClip?.renderedFile]);

  const targetDurationSec =
    durationPreset === 'custom'
      ? Math.max(10, Math.min(300, customDurationSec || 45))
      : Number(durationPreset);

  const handleAnalyzeFullVideo = async () => {
    setErrorMsg(null);
    try {
      const res = await fetch('/api/clips/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          targetDurationSec,
          clipCount,
          autoRender: project.hasLocalMedia,
          aspectRatio,
          burnCaptions,
          captionStyle,
        }),
      });
      const data = (await res.json()) as { jobId?: string; error?: string };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Failed to start viral clip analysis.');
      }

      const done = await pollJobUntilDone<{
        clips: ViralClipSuggestion[];
        durationSec?: number;
        transcriptCount: number;
      }>(data.jobId, (job) => setActiveJob(job));

      setActiveJob(null);
      if (done.result?.clips) {
        const nextClips = done.result.clips;
        setClips(nextClips);
        setSelectedClipId(nextClips[0]?.id ?? null);
        onProjectUpdated({
          ...project,
          metadata: done.result.durationSec
            ? { ...project.metadata, durationSec: done.result.durationSec }
            : project.metadata,
          clips: nextClips,
        });
      }
    } catch (err) {
      setActiveJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'Viral clip analysis failed.');
    }
  };

  const handleAttachLocalVideo = (
    file: File,
    pendingTarget?: { clip: ViralClipSuggestion; index: number } | null
  ) => {
    setErrorMsg(null);
    setAttachProgress(0);
    const formData = new FormData();
    formData.append('video', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projects/${encodeURIComponent(project.id)}/attach-video`);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        setAttachProgress(Math.round((ev.loaded / ev.total) * 100));
      }
    };
    xhr.onload = () => {
      setAttachProgress(null);
      try {
        const parsed = JSON.parse(xhr.responseText) as {
          project?: ProjectRecord;
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.project) {
          onProjectUpdated(parsed.project);
          if (pendingTarget) {
            const matchedClip =
              parsed.project.clips.find((c) => c.id === pendingTarget.clip.id) ??
              pendingTarget.clip;
            void handleDownloadClip(matchedClip, pendingTarget.index, parsed.project);
          }
        } else {
          setErrorMsg(parsed.error || 'Failed to attach video file.');
        }
      } catch {
        setErrorMsg('Unexpected response while attaching video.');
      }
    };
    xhr.onerror = () => {
      setAttachProgress(null);
      setErrorMsg('Network error while uploading video file.');
    };
    xhr.send(formData);
  };

  const handleSaveClipEdits = async (): Promise<ViralClipSuggestion | null> => {
    if (!selectedClip) return null;
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/clips/${encodeURIComponent(project.id)}/${encodeURIComponent(selectedClip.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            startSec: editStart,
            endSec: Math.max(editStart + 2, editEnd),
            captions: editCaptions,
          }),
        }
      );
      const data = (await res.json()) as {
        clip?: ViralClipSuggestion;
        error?: string;
      };
      if (!res.ok || !data.clip) {
        throw new Error(data.error || 'Unable to save clip edits.');
      }
      const nextClips = clips.map((c) => (c.id === data.clip!.id ? data.clip! : c));
      setClips(nextClips);
      setEditsDirty(false);
      onProjectUpdated({ ...project, clips: nextClips });
      return data.clip;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save clip edits.');
      return null;
    }
  };

  const handleRenderSingleClip = async (clip: ViralClipSuggestion) => {
    setErrorMsg(null);
    try {
      if (editsDirty && selectedClip?.id === clip.id) {
        await handleSaveClipEdits();
      }

      const res = await fetch('/api/clips/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          clipId: clip.id,
          aspectRatio,
          burnCaptions,
          captionStyle,
        }),
      });
      const data = (await res.json()) as { jobId?: string; error?: string };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Failed to queue clip export.');
      }

      const done = await pollJobUntilDone<{
        clip: ViralClipSuggestion;
        project?: ProjectRecord;
      }>(data.jobId, (job) => setActiveJob(job));
      setActiveJob(null);

      if (done.result?.clip) {
        const updatedClip = done.result.clip;
        const baseProj = done.result.project ?? project;
        const nextClips = (baseProj.clips.length > 0 ? baseProj.clips : clips).map((c) =>
          c.id === updatedClip.id ? updatedClip : c
        );
        setClips(nextClips);
        setPreviewMode('rendered');
        onProjectUpdated({ ...baseProj, clips: nextClips });
      }
    } catch (err) {
      setActiveJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'Clip render failed.');
    }
  };

  const getClipDownloadFilename = (clip: ViralClipSuggestion, clipIndex: number): string => {
    const slug =
      clip.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || clip.id;
    return `clip_${String(clipIndex + 1).padStart(2, '0')}_${slug}.mp4`;
  };

  const getClipDownloadUrl = (
    projectId: string,
    clip: ViralClipSuggestion,
    clipIndex: number
  ): string => {
    if (!clip.renderedFile) return '';
    const downloadName = getClipDownloadFilename(clip, clipIndex);
    return `/api/media/${encodeURIComponent(projectId)}/${clip.renderedFile}?download=1&filename=${encodeURIComponent(downloadName)}`;
  };

  const isClipReadyForDirectDownload = (clip: ViralClipSuggestion): boolean => {
    const hasPendingEdits = editsDirty && selectedClip?.id === clip.id;
    if (hasPendingEdits || !clip.renderedFile) return false;
    return (
      clip.renderedAspectRatio === aspectRatio &&
      clip.renderedWithCaptions === burnCaptions &&
      (!burnCaptions ||
        !clip.renderedCaptionStyle ||
        clip.renderedCaptionStyle === captionStyle)
    );
  };

  const triggerIframeDownload = (url: string) => {
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.src = url;
    document.body.appendChild(iframe);
    window.setTimeout(() => {
      iframe.remove();
    }, 60_000);
  };

  const markNativeDownloadStarted = (clipId: string) => {
    setClipDownloads((prev) => ({
      ...prev,
      [clipId]: { progress: 100, stage: 'Clip download started', completed: true },
    }));
    window.setTimeout(() => {
      setClipDownloads((prev) => {
        const current = prev[clipId];
        if (!current?.completed) return prev;
        const next = { ...prev };
        delete next[clipId];
        return next;
      });
    }, 2200);
  };

  const handleDownloadClip = async (
    clip: ViralClipSuggestion,
    clipIndex: number,
    overrideProject?: ProjectRecord
  ) => {
    const activeState = clipDownloads[clip.id];
    if (activeState && !activeState.completed && !activeState.error) return;
    setErrorMsg(null);

    const setDlState = (
      state: { progress: number; stage: string; completed?: boolean; error?: string } | null
    ) => {
      setClipDownloads((prev) => {
        if (state === null) {
          const next = { ...prev };
          delete next[clip.id];
          return next;
        }
        return { ...prev, [clip.id]: state };
      });
    };

    try {
      let currentClip = clip;
      let latestProject = overrideProject ?? project;
      const hasPendingEdits = editsDirty && selectedClip?.id === clip.id;

      if (hasPendingEdits) {
        setDlState({ progress: 5, stage: 'Saving clip edits...' });
        const saved = await handleSaveClipEdits();
        if (saved) {
          currentClip = saved;
        }
      }

      const matchesCurrentSettings =
        Boolean(currentClip.renderedFile) &&
        currentClip.renderedAspectRatio === aspectRatio &&
        currentClip.renderedWithCaptions === burnCaptions &&
        (!burnCaptions ||
          !currentClip.renderedCaptionStyle ||
          currentClip.renderedCaptionStyle === captionStyle);

      if (!currentClip.renderedFile || !matchesCurrentSettings || hasPendingEdits) {
        setDlState({
          progress: 6,
          stage: latestProject.hasLocalMedia
            ? 'Trimming & processing clip...'
            : 'Fetching & trimming YouTube clip...',
        });

        const res = await fetch('/api/clips/render', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: latestProject.id,
            clipId: currentClip.id,
            aspectRatio,
            burnCaptions,
            captionStyle,
          }),
        });
        const data = (await res.json()) as { jobId?: string; error?: string };
        if (!res.ok || !data.jobId) {
          throw new Error(data.error || 'Failed to prepare clip for download.');
        }

        const done = await pollJobUntilDone<{
          clip: ViralClipSuggestion;
          project?: ProjectRecord;
        }>(data.jobId, (job) => {
          const scaledPct = Math.max(8, Math.min(92, Math.round(job.progress * 0.92)));
          setDlState({
            progress: scaledPct,
            stage: job.stage || 'Processing trimmed clip...',
          });
        });

        if (!done.result?.clip?.renderedFile) {
          throw new Error('Processed clip output was not generated.');
        }

        currentClip = done.result.clip;
        latestProject = done.result.project ?? latestProject;
        setClips((prev) => {
          const nextClips = prev.map((c) => (c.id === currentClip.id ? currentClip : c));
          onProjectUpdated({ ...latestProject, clips: nextClips });
          return nextClips;
        });
        if (selectedClipId === currentClip.id) {
          setPreviewMode('rendered');
        }
      }

      const downloadUrl = getClipDownloadUrl(latestProject.id, currentClip, clipIndex);
      if (!downloadUrl) {
        throw new Error('Rendered clip URL is unavailable.');
      }

      setDlState({ progress: 98, stage: 'Starting MP4 download...' });
      triggerIframeDownload(downloadUrl);

      setDlState({ progress: 100, stage: 'Clip download started', completed: true });
      window.setTimeout(() => {
        setClipDownloads((prev) => {
          const current = prev[clip.id];
          if (!current?.completed) return prev;
          const next = { ...prev };
          delete next[clip.id];
          return next;
        });
      }, 2400);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Clip download failed.';
      setDlState({ progress: 0, stage: '', error: msg });
      setErrorMsg(msg);
    }
  };

  const handleRenderAllClips = async () => {
    if (clips.length === 0) return;
    setErrorMsg(null);
    try {
      if (editsDirty) {
        await handleSaveClipEdits();
      }
      const res = await fetch('/api/clips/render-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          aspectRatio,
          burnCaptions,
          captionStyle,
        }),
      });
      const data = (await res.json()) as { jobId?: string; error?: string };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Failed to start batch export.');
      }

      const done = await pollJobUntilDone<{ clips: ViralClipSuggestion[] }>(
        data.jobId,
        (job) => setActiveJob(job)
      );
      setActiveJob(null);

      if (done.result?.clips) {
        setClips(done.result.clips);
        setPreviewMode('rendered');
        onProjectUpdated({ ...project, clips: done.result.clips });
      }
    } catch (err) {
      setActiveJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'Batch render failed.');
    }
  };

  const playClipSegmentFromStart = (offsetSec = 0) => {
    const el = videoRef.current;
    if (!el || !selectedClip) return;
    if (previewMode === 'rendered' && selectedClip.renderedFile) {
      el.currentTime = offsetSec;
      void el.play();
    } else {
      el.currentTime = editStart + offsetSec;
      void el.play();
    }
  };

  const activeCaptionText = useMemo(() => {
    if (!burnCaptions || !selectedClip) return '';
    if (
      previewMode === 'rendered' &&
      selectedClip.renderedFile &&
      selectedClip.renderedWithCaptions
    ) {
      return '';
    }
    const match = editCaptions.find(
      (c) => localTimeSec >= c.startSec && localTimeSec <= c.endSec
    );
    return match?.text ?? '';
  }, [burnCaptions, selectedClip, previewMode, editCaptions, localTimeSec]);

  const isBusy = activeJob !== null || attachProgress !== null;

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-6">
      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-red-500/40 bg-red-950/30 px-4 py-3 text-sm text-red-200"
        >
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Notice for YouTube URL-only mode with instant local file attach option */}
      {!project.hasLocalMedia && (
        <div className="rounded-xl border border-[#2B3347] bg-[#12151C] px-5 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-2xl">
            <p className="text-sm font-medium text-slate-100">
              YouTube AI Analysis Mode
            </p>
            <p className="mt-0.5 text-xs text-slate-400">
              AI clip detection and synchronized captions run directly on your YouTube link. To export standalone MP4 files, attach the video file from your computer below.
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <input
              ref={attachFileRef}
              type="file"
              accept="video/*,.mp4,.mov,.webm,.mkv,.m4v"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                const pendingTarget = pendingAttachClipRef.current;
                pendingAttachClipRef.current = null;
                if (file) handleAttachLocalVideo(file, pendingTarget);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                pendingAttachClipRef.current = null;
                attachFileRef.current?.click();
              }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#1E2432] hover:bg-[#283042] border border-[#364057] text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5 text-[#FB923C]" />
              {attachProgress !== null
                ? `Uploading ${attachProgress}%...`
                : 'Attach Video File for MP4 Export'}
            </button>
          </div>
        </div>
      )}

      {/* Top Configuration Rail */}
      <div className="rounded-xl border border-[#222733] bg-[#12151C] p-5">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="flex flex-wrap items-end gap-6">
            {/* Clip Duration */}
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-2">
                Preferred Clip Duration
              </span>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                  {(['30', '60', '90', 'custom'] as const).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={isBusy}
                      onClick={() => setDurationPreset(preset)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        durationPreset === preset
                          ? 'bg-[#1F2533] text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {preset === 'custom' ? 'Custom' : `${preset}s`}
                    </button>
                  ))}
                </div>
                {durationPreset === 'custom' && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={10}
                      max={300}
                      value={customDurationSec}
                      onChange={(e) => setCustomDurationSec(Number(e.target.value))}
                      className="w-20 rounded-lg border border-[#2A3040] bg-[#0B0D11] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-100 focus:border-[#F97316] focus:outline-none"
                    />
                    <span className="text-xs text-slate-400">sec</span>
                  </div>
                )}
              </div>
            </div>

            {/* Clip Count */}
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-2">
                Clips to Extract
              </span>
              <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                {[3, 4, 6, 8].map((n) => (
                  <button
                    key={n}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setClipCount(n)}
                    className={`px-3 py-1.5 text-xs font-mono tabular-nums rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      clipCount === n
                        ? 'bg-[#1F2533] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            {/* Export Aspect Ratio */}
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-2">
                Export Framing
              </span>
              <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                {(
                  [
                    { id: '9:16', label: '9:16 Vertical' },
                    { id: 'original', label: 'Original' },
                    { id: '1:1', label: '1:1 Square' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setAspectRatio(opt.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      aspectRatio === opt.id
                        ? 'bg-[#1F2533] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* AI Captions Choice */}
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-2">
                AI Captions
              </span>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                  <button
                    type="button"
                    onClick={() => setBurnCaptions(true)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      burnCaptions
                        ? 'bg-[#F97316] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Captions className="w-3.5 h-3.5" />
                    Add AI Captions
                  </button>
                  <button
                    type="button"
                    onClick={() => setBurnCaptions(false)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      !burnCaptions
                        ? 'bg-[#1F2533] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    No Captions
                  </button>
                </div>
                {burnCaptions && (
                  <select
                    value={captionStyle}
                    onChange={(e) =>
                      setCaptionStyle(e.target.value as CaptionStyleOption)
                    }
                    className="rounded-lg border border-[#2A3040] bg-[#0B0D11] px-2.5 py-2 text-xs text-slate-200 focus:border-[#F97316] focus:outline-none"
                  >
                    <option value="studio">Studio Box</option>
                    <option value="highlight">Amber Highlight</option>
                    <option value="minimal">Minimal Clean</option>
                  </select>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={handleAnalyzeFullVideo}
            className="inline-flex items-center gap-2 py-2.5 px-5 rounded-lg bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-4 h-4" />
            {clips.length > 0
              ? 'Re-Analyze & Generate Clips'
              : project.hasLocalMedia
                ? 'Find & Generate Viral Clips'
                : 'Find Viral Clips'}
          </button>
        </div>

        {activeJob && (
          <div className="mt-4 pt-4 border-t border-[#222733]">
            <div className="flex items-center justify-between text-xs mb-2">
              <span className="text-slate-200">{activeJob.stage}</span>
              <span className="font-mono tabular-nums text-[#FB923C]">
                {activeJob.progress}%
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-[#1E2330] overflow-hidden">
              <div
                className="h-full bg-[#F97316] transition-all duration-200"
                style={{ width: `${activeJob.progress}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Empty State before analysis */}
      {clips.length === 0 ? (
        <div className="rounded-xl border border-[#222733] bg-[#12151C] px-6 py-14 text-center">
          <Scissors className="w-8 h-8 text-slate-500 mx-auto mb-3" />
          <h2 className="text-lg font-semibold text-slate-100">
            Ready to find viral moments and generate clips
          </h2>
          <p className="mt-1.5 text-sm text-slate-400 max-w-xl mx-auto">
            Choose your preferred duration ({targetDurationSec}s) and whether to burn in AI captions, then click <strong className="text-slate-200">Find & Generate Viral Clips</strong> above to analyze the full timeline and produce downloadable clips.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Generated Viral Moments List */}
          <div className="lg:col-span-5 rounded-xl border border-[#222733] bg-[#12151C] overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[#222733]">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Viral Clips ({clips.length})
                </h2>
                <p className="text-xs text-slate-400">
                  Preview individually, edit captions, or download MP4
                </p>
              </div>
              {project.hasLocalMedia && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleRenderAllClips}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1E2432] hover:bg-[#283042] border border-[#313A4F] disabled:opacity-50 text-xs font-medium text-slate-100 transition-colors whitespace-nowrap shrink-0"
                >
                  <Layers className="w-3.5 h-3.5 text-[#FB923C]" />
                  Re-Export All
                </button>
              )}
            </div>

            <div className="divide-y divide-[#1E2330] max-h-[680px] overflow-y-auto">
              {clips.map((clip, idx) => {
                const isSelected = clip.id === selectedClipId;
                const clipDur = Math.round(clip.endSec - clip.startSec);
                const dlState = clipDownloads[clip.id];
                const isDownloadingThis = Boolean(
                  dlState && !dlState.completed && !dlState.error
                );
                const readyForDirect = isClipReadyForDirectDownload(clip);
                const directUrl = getClipDownloadUrl(project.id, clip, idx);
                const directFilename = getClipDownloadFilename(clip, idx);
                return (
                  <div
                    key={clip.id}
                    onClick={() => setSelectedClipId(clip.id)}
                    className={`p-4 cursor-pointer transition-colors ${
                      isSelected ? 'bg-[#191F2C]' : 'hover:bg-[#151922]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs text-slate-400 tabular-nums flex items-center gap-1.5">
                          <span className="font-mono text-slate-500">
                            0{idx + 1}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{clip.category}</span>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#FB923C] font-medium">
                            Score {clip.viralityScore}/100
                          </span>
                        </div>
                        <h3 className="mt-1 text-sm font-semibold text-slate-100 leading-snug">
                          {clip.title}
                        </h3>
                      </div>

                      <a
                        href={`/api/clips/${project.id}/${clip.id}/subtitles.srt`}
                        download={`${clip.id}.srt`}
                        onClick={(e) => e.stopPropagation()}
                        className="px-2 py-1 rounded border border-[#2F374B] bg-[#0B0D11] hover:border-slate-500 text-[11px] font-medium text-slate-300 whitespace-nowrap shrink-0"
                      >
                        .SRT
                      </a>
                    </div>

                    <p className="mt-1.5 text-xs text-slate-400 line-clamp-2 leading-relaxed">
                      {clip.reason}
                    </p>

                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                      <span>
                        {formatTimecode(clip.startSec)} – {formatTimecode(clip.endSec)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{clipDur}s</span>
                      <span aria-hidden="true">·</span>
                      <span>{clip.captions.length} caption lines</span>
                      {clip.renderedFile && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-emerald-400 font-sans inline-flex items-center gap-1">
                            <Check className="w-3 h-3" />
                            {clip.renderedWithCaptions ? 'With Captions' : 'Clean'} ({clip.renderedAspectRatio})
                          </span>
                        </>
                      )}
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-[#1E2330]/80 space-y-2">
                      {readyForDirect && !isDownloadingThis && attachProgress === null ? (
                        <a
                          href={directUrl}
                          download={directFilename}
                          onClick={(e) => {
                            e.stopPropagation();
                            markNativeDownloadStarted(clip.id);
                          }}
                          className={`w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium text-white transition-colors whitespace-nowrap ${
                            dlState?.completed
                              ? 'bg-[#15803D]'
                              : 'bg-[#16A34A] hover:bg-[#15803D]'
                          }`}
                        >
                          {dlState?.completed ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          {dlState?.completed ? 'Downloaded MP4' : 'Download Clip'}
                        </a>
                      ) : (
                        <button
                          type="button"
                          disabled={isDownloadingThis || attachProgress !== null}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDownloadClip(clip, idx);
                          }}
                          className={`w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium text-white transition-colors whitespace-nowrap ${
                            dlState?.completed
                              ? 'bg-[#15803D]'
                              : isDownloadingThis
                                ? 'bg-[#1E2432] border border-[#313A4F] cursor-wait'
                                : 'bg-[#16A34A] hover:bg-[#15803D] disabled:opacity-50'
                          }`}
                        >
                          {isDownloadingThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FB923C]" />
                          ) : dlState?.completed ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          {isDownloadingThis
                            ? `Processing ${dlState?.progress ?? 0}%...`
                            : dlState?.completed
                              ? 'Downloaded MP4'
                              : 'Download Clip'}
                        </button>
                      )}

                      {dlState && !dlState.completed && !dlState.error && (
                        <div>
                          <div className="flex items-center justify-between text-[11px] mb-1">
                            <span className="text-slate-300 truncate pr-2">
                              {dlState.stage}
                            </span>
                            <span className="font-mono tabular-nums text-[#FB923C] shrink-0">
                              {dlState.progress}%
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-[#0B0D11] overflow-hidden">
                            <div
                              className="h-full bg-[#F97316] transition-all duration-200"
                              style={{ width: `${dlState.progress}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {dlState?.error && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="rounded-lg border border-red-500/40 bg-red-950/30 px-3 py-2 text-[11px] text-red-200 space-y-2"
                        >
                          <div className="flex items-start gap-2">
                            <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                            <span className="leading-relaxed">{dlState.error}</span>
                          </div>
                          {!project.hasLocalMedia && (
                            <button
                              type="button"
                              disabled={attachProgress !== null}
                              onClick={() => {
                                pendingAttachClipRef.current = { clip, index: idx };
                                attachFileRef.current?.click();
                              }}
                              className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-[#1E2432] hover:bg-[#283042] border border-[#364057] text-[11px] font-medium text-white transition-colors"
                            >
                              <Upload className="w-3 h-3 text-[#FB923C]" />
                              {attachProgress !== null
                                ? `Uploading ${attachProgress}%...`
                                : 'Attach Video File & Download Clip'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Right: Clip Preview Player & Synchronized Subtitle Editor */}
          {selectedClip && (
            <div className="lg:col-span-7 rounded-xl border border-[#222733] bg-[#12151C] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-[#222733]">
                <div className="flex items-center gap-2">
                  {project.hasLocalMedia && (
                    <>
                      <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                        <button
                          type="button"
                          onClick={() => setPreviewMode('source')}
                          className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                            previewMode === 'source'
                              ? 'bg-[#1F2533] text-white'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          Source Segment
                        </button>
                        <button
                          type="button"
                          disabled={!selectedClip.renderedFile}
                          onClick={() => setPreviewMode('rendered')}
                          className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                            previewMode === 'rendered'
                              ? 'bg-[#16A34A] text-white'
                              : selectedClip.renderedFile
                                ? 'text-slate-400 hover:text-slate-200'
                                : 'text-slate-600 cursor-not-allowed'
                          }`}
                        >
                          Rendered MP4
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => playClipSegmentFromStart(0)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2A3040] bg-[#0B0D11] hover:border-slate-500 text-xs font-medium text-slate-200 whitespace-nowrap shrink-0"
                      >
                        <Play className="w-3.5 h-3.5 text-[#FB923C]" />
                        Play Clip
                      </button>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <a
                    href={`/api/clips/${project.id}/${selectedClip.id}/subtitles.srt`}
                    download={`${selectedClip.id}.srt`}
                    className="px-3 py-1.5 rounded-lg border border-[#272D3D] bg-[#0B0D11] hover:border-slate-500 text-xs font-medium text-slate-300 whitespace-nowrap shrink-0"
                  >
                    Download .SRT
                  </a>

                  {project.hasLocalMedia && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleRenderSingleClip(selectedClip)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
                    >
                      <Scissors className="w-3.5 h-3.5" />
                      {selectedClip.renderedFile
                        ? burnCaptions
                          ? 'Re-Render With Captions'
                          : 'Re-Render Without Captions'
                        : 'Render Clip MP4'}
                    </button>
                  )}

                  {(() => {
                    const selectedIdx = Math.max(
                      0,
                      clips.findIndex((c) => c.id === selectedClip.id)
                    );
                    const selectedDl = clipDownloads[selectedClip.id];
                    const selectedBusy = Boolean(
                      selectedDl && !selectedDl.completed && !selectedDl.error
                    );
                    const readyForDirect = isClipReadyForDirectDownload(selectedClip);

                    if (readyForDirect && !selectedBusy && attachProgress === null) {
                      return (
                        <a
                          href={getClipDownloadUrl(project.id, selectedClip, selectedIdx)}
                          download={getClipDownloadFilename(selectedClip, selectedIdx)}
                          onClick={() => markNativeDownloadStarted(selectedClip.id)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
                        >
                          {selectedDl?.completed ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          {selectedDl?.completed ? 'Downloaded MP4' : 'Download Clip'}
                        </a>
                      );
                    }

                    return (
                      <button
                        type="button"
                        disabled={selectedBusy || attachProgress !== null}
                        onClick={() => void handleDownloadClip(selectedClip, selectedIdx)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
                      >
                        {selectedBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        {selectedBusy
                          ? `Processing ${selectedDl?.progress ?? 0}%`
                          : 'Download Clip'}
                      </button>
                    );
                  })()}
                </div>
              </div>

              {/* Video Monitor */}
              <div className="bg-[#07080B] flex items-center justify-center p-4">
                {!project.hasLocalMedia && project.youtubeVideoId ? (
                  <iframe
                    key={`yt_${project.youtubeVideoId}_${Math.floor(editStart)}_${Math.ceil(editEnd)}`}
                    src={`https://www.youtube.com/embed/${project.youtubeVideoId}?start=${Math.floor(
                      editStart
                    )}&end=${Math.ceil(editEnd)}&rel=0`}
                    title={selectedClip.title}
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                    className="w-full aspect-video max-h-[400px] rounded border border-[#1E2330]"
                  />
                ) : (
                  <div className="relative inline-flex">
                    <video
                      ref={videoRef}
                      key={
                        previewMode === 'rendered' && selectedClip.renderedFile
                          ? `ren_${selectedClip.renderedFile}`
                          : `src_${project.id}_${selectedClip.id}`
                      }
                      src={
                        previewMode === 'rendered' && selectedClip.renderedFile
                          ? `/api/media/${project.id}/${selectedClip.renderedFile}`
                          : `/api/media/${project.id}/${project.originalFile}`
                      }
                      controls
                      onLoadedMetadata={(e) => {
                        if (previewMode === 'source') {
                          e.currentTarget.currentTime = editStart;
                        }
                      }}
                      onTimeUpdate={(e) => {
                        const t = e.currentTarget.currentTime;
                        if (previewMode === 'rendered' && selectedClip.renderedFile) {
                          setLocalTimeSec(t);
                        } else {
                          setLocalTimeSec(Math.max(0, t - editStart));
                          if (t >= editEnd && !e.currentTarget.paused) {
                            e.currentTarget.pause();
                          }
                        }
                      }}
                      className="max-h-[420px] w-auto max-w-full block rounded"
                    />

                    {activeCaptionText && (
                      <div className="pointer-events-none absolute inset-x-4 bottom-12 flex justify-center">
                        <span
                          className={`px-3 py-1.5 rounded text-center text-sm md:text-base leading-snug max-w-[90%] ${
                            captionStyle === 'highlight'
                              ? 'bg-black/80 text-amber-300 font-bold tracking-wide'
                              : captionStyle === 'minimal'
                                ? 'text-white font-medium drop-shadow-[0_2px_4px_rgba(0,0,0,0.95)]'
                                : 'bg-black/85 text-white font-semibold'
                          }`}
                        >
                          {activeCaptionText}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Clip Trim + Caption Editor */}
              <div className="p-4 border-t border-[#222733] space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <label className="text-xs text-slate-400 flex items-center gap-2">
                      Start (s)
                      <input
                        type="number"
                        step={0.5}
                        min={0}
                        max={Math.max(0, editEnd - 2)}
                        value={editStart}
                        onChange={(e) => {
                          setEditStart(Number(e.target.value));
                          setEditsDirty(true);
                        }}
                        className="w-24 rounded border border-[#2A3040] bg-[#0B0D11] px-2.5 py-1 text-xs font-mono tabular-nums text-slate-100"
                      />
                    </label>
                    <label className="text-xs text-slate-400 flex items-center gap-2">
                      End (s)
                      <input
                        type="number"
                        step={0.5}
                        min={editStart + 2}
                        max={project.metadata.durationSec}
                        value={editEnd}
                        onChange={(e) => {
                          setEditEnd(Number(e.target.value));
                          setEditsDirty(true);
                        }}
                        className="w-24 rounded border border-[#2A3040] bg-[#0B0D11] px-2.5 py-1 text-xs font-mono tabular-nums text-slate-100"
                      />
                    </label>
                    <span className="font-mono text-xs tabular-nums text-slate-400">
                      Duration: {Math.max(0, editEnd - editStart).toFixed(1)}s
                    </span>
                  </div>

                  {editsDirty && (
                    <button
                      type="button"
                      onClick={handleSaveClipEdits}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1E2432] hover:bg-[#283042] border border-[#3B465E] text-xs font-medium text-white whitespace-nowrap shrink-0"
                    >
                      <Save className="w-3.5 h-3.5 text-[#FB923C]" />
                      Save Changes
                    </button>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-xs font-semibold text-slate-300">
                      Synchronized AI Subtitles ({editCaptions.length} cues)
                    </h4>
                    <span className="text-[11px] text-slate-500">
                      Click timestamp to seek · Edit text before exporting
                    </span>
                  </div>
                  <div className="max-h-[210px] overflow-y-auto space-y-1.5 pr-1">
                    {editCaptions.length === 0 ? (
                      <p className="text-xs text-slate-500 py-3">
                        No dialogue cues detected inside this clip segment.
                      </p>
                    ) : (
                      editCaptions.map((cap, i) => {
                        const isCurrent =
                          localTimeSec >= cap.startSec && localTimeSec <= cap.endSec;
                        return (
                          <div
                            key={`${cap.startSec}_${i}`}
                            className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5 transition-colors ${
                              isCurrent
                                ? 'border-[#F97316]/70 bg-[#1B202D]'
                                : 'border-[#222733] bg-[#0B0D11]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => playClipSegmentFromStart(cap.startSec)}
                              className="font-mono text-[11px] tabular-nums text-[#FB923C] hover:underline shrink-0"
                            >
                              {cap.startSec.toFixed(1)}s–{cap.endSec.toFixed(1)}s
                            </button>
                            <input
                              type="text"
                              value={cap.text}
                              onChange={(e) => {
                                const val = e.target.value;
                                setEditCaptions((prev) =>
                                  prev.map((item, idx) =>
                                    idx === i ? { ...item, text: val } : item
                                  )
                                );
                                setEditsDirty(true);
                              }}
                              className="flex-1 bg-transparent text-xs text-slate-100 focus:outline-none"
                            />
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
