import React, { useRef, useState } from 'react';
import { Upload, Link2, Film, AlertCircle } from 'lucide-react';
import type { JobRecord, ProjectRecord } from '../types';
import { formatFileSize, pollJobUntilDone } from '../utils/format';

interface SourceIntakePanelProps {
  initialMode: 'watermark' | 'clips';
  onProjectReady: (project: ProjectRecord, targetMode: 'watermark' | 'clips') => void;
}

export const SourceIntakePanel: React.FC<SourceIntakePanelProps> = ({
  initialMode,
  onProjectReady,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadingName, setUploadingName] = useState<string>('');
  const [uploadingSize, setUploadingSize] = useState<number>(0);

  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [ytJob, setYtJob] = useState<JobRecord<{ project: ProjectRecord }> | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleFileUpload = (file: File) => {
    setErrorMsg(null);
    setUploadingName(file.name);
    setUploadingSize(file.size);
    setUploadProgress(0);

    const formData = new FormData();
    formData.append('video', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/projects/upload');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        setUploadProgress(Math.round((ev.loaded / ev.total) * 100));
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText) as {
          project?: ProjectRecord;
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.project) {
          setUploadProgress(null);
          onProjectReady(parsed.project, initialMode);
        } else {
          setUploadProgress(null);
          setErrorMsg(parsed.error || 'Video upload failed.');
        }
      } catch {
        setUploadProgress(null);
        setErrorMsg('Unexpected server response during upload.');
      }
    };

    xhr.onerror = () => {
      setUploadProgress(null);
      setErrorMsg('Network error while uploading video.');
    };

    xhr.send(formData);
  };

  const handleYouTubeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!youtubeUrl.trim()) {
      setErrorMsg('Enter a YouTube video URL to continue.');
      return;
    }

    try {
      const res = await fetch('/api/projects/youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: youtubeUrl.trim() }),
      });
      const data = (await res.json()) as {
        jobId?: string;
        error?: string;
      };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Unable to start YouTube import.');
      }

      const completed = await pollJobUntilDone<{ project: ProjectRecord }>(
        data.jobId,
        (job) => setYtJob(job)
      );
      if (completed.result?.project) {
        setYtJob(null);
        onProjectReady(completed.result.project, 'clips');
      }
    } catch (err) {
      setYtJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'YouTube import failed.');
    }
  };

  const isBusy = uploadProgress !== null || ytJob !== null;

  return (
    <section className="max-w-[1200px] mx-auto px-6 py-10">
      <div className="mb-8 max-w-2xl">
        <h1 className="text-3xl md:text-4xl font-semibold tracking-tight text-slate-100 [text-wrap:balance]">
          Load source media into your post-production workspace
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-slate-400">
          Upload any video directly to remove static or moving watermarks while preserving original resolution and audio, or import long-form footage and YouTube links to extract captioned viral clips.
        </p>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-3 rounded-lg border border-red-500/40 bg-red-950/30 px-4 py-3 text-sm text-red-200"
        >
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Direct Upload Zone */}
        <div className="lg:col-span-7 flex flex-col rounded-xl border border-[#222733] bg-[#12151C] p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">
                Direct Video Upload
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Required for Watermark Remover · Recommended for 1hr+ long-form videos
              </p>
            </div>
            <Film className="w-5 h-5 text-slate-500 shrink-0" />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="video/*,.mp4,.mov,.webm,.mkv,.m4v"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleFileUpload(file);
              e.target.value = '';
            }}
          />

          <button
            type="button"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              if (!isBusy) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              if (isBusy) return;
              const file = e.dataTransfer.files?.[0];
              if (file) handleFileUpload(file);
            }}
            className={`flex-1 min-h-[240px] flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-10 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] ${
              dragActive
                ? 'border-[#F97316] bg-[#F97316]/10'
                : 'border-[#2D3446] bg-[#0B0D11]/60 hover:border-slate-500'
            } ${isBusy ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
          >
            {uploadProgress !== null ? (
              <div className="w-full max-w-sm">
                <div className="flex items-center justify-between text-xs text-slate-300 mb-2">
                  <span className="truncate max-w-[220px] font-medium">
                    {uploadingName}
                  </span>
                  <span className="font-mono tabular-nums text-[#FB923C]">
                    {uploadProgress}%
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-[#1E2330] overflow-hidden">
                  <div
                    className="h-full bg-[#F97316] transition-all duration-150"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
                <p className="mt-2.5 text-xs text-slate-400 tabular-nums">
                  Uploading {formatFileSize(uploadingSize)} to workspace...
                </p>
              </div>
            ) : (
              <>
                <div className="w-11 h-11 rounded-lg border border-[#272D3D] bg-[#161A23] flex items-center justify-center mb-4">
                  <Upload className="w-5 h-5 text-[#FB923C]" />
                </div>
                <p className="text-sm font-medium text-slate-200">
                  Drop a video file here, or click to browse
                </p>
                <p className="mt-1.5 text-xs text-slate-400">
                  MP4, MOV, WebM, MKV · Up to 2 GB · Preserves native resolution & audio
                </p>
              </>
            )}
          </button>
        </div>

        {/* YouTube Link Importer */}
        <div className="lg:col-span-5 flex flex-col rounded-xl border border-[#222733] bg-[#12151C] p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">
                YouTube Link Import
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Analyze full YouTube videos for Viral Clip Generator
              </p>
            </div>
            <Link2 className="w-5 h-5 text-slate-500 shrink-0" />
          </div>

          <form onSubmit={handleYouTubeSubmit} className="flex-1 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="youtube-url-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Video URL
                </label>
                <input
                  id="youtube-url-input"
                  type="url"
                  disabled={isBusy}
                  value={youtubeUrl}
                  onChange={(e) => setYoutubeUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=..."
                  className="w-full rounded-lg border border-[#2A3040] bg-[#0B0D11] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-[#F97316] focus:outline-none"
                />
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  Paste any YouTube watch, Shorts, or live replay link to analyze the full video and extract captioned clips.
                </p>
              </div>

              {ytJob && (
                <div className="rounded-lg border border-[#272D3D] bg-[#0B0D11] p-3.5">
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <span className="text-slate-300 truncate pr-2">{ytJob.stage}</span>
                    <span className="font-mono tabular-nums text-[#FB923C]">
                      {ytJob.progress}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-[#1E2330] overflow-hidden">
                    <div
                      className="h-full bg-[#F97316] transition-all duration-200"
                      style={{ width: `${ytJob.progress}%` }}
                    />
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={isBusy}
              className="w-full py-2.5 px-4 rounded-lg bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0"
            >
              {ytJob ? 'Importing Video...' : 'Import YouTube Video'}
            </button>
          </form>
        </div>
      </div>

      {/* Concise workflow overview */}
      <div className="mt-8 grid grid-cols-1 md:grid-cols-2 gap-6 pt-6 border-t border-[#1E2330]">
        <div>
          <h3 className="text-sm font-semibold text-slate-200">
            01. AI Video Watermark Remover
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">
            Samples chronological frames via Gemini Vision to locate Gemini, social, or studio watermarks—both static corner stamps and moving trajectories—then cleans them with time-keyframed FFmpeg delogo filtering while preserving audio and resolution.
          </p>
        </div>
        <div>
          <h3 className="text-sm font-semibold text-slate-200">
            02. AI Viral Clip Generator
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">
            Processes complete 1hr+ videos via chunked audio transcription and full-timeline visual sampling to surface high-engagement hooks, cut custom-duration clips (30s, 60s, or custom), and burn in synchronized subtitles.
          </p>
        </div>
      </div>
    </section>
  );
};
