import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ScanSearch,
  Eraser,
  Download,
  Plus,
  Trash2,
  Eye,
  EyeOff,
  AlertCircle,
  Crosshair,
} from 'lucide-react';
import type {
  JobRecord,
  ProjectRecord,
  SampleFrameItem,
  WatermarkRegion,
} from '../types';
import {
  formatTimecode,
  interpolateWatermarkAtTime,
  pollJobUntilDone,
} from '../utils/format';

interface WatermarkStudioProps {
  project: ProjectRecord;
  onProjectUpdated: (updated: ProjectRecord) => void;
}

export const WatermarkStudio: React.FC<WatermarkStudioProps> = ({
  project,
  onProjectUpdated,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const [regions, setRegions] = useState<WatermarkRegion[]>(project.watermarks);
  const [selectedId, setSelectedId] = useState<string | null>(
    project.watermarks[0]?.id ?? null
  );
  const [sampleFrames, setSampleFrames] = useState<SampleFrameItem[]>([]);
  const [detectionSummary, setDetectionSummary] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<'original' | 'cleaned'>(
    project.cleanedFile ? 'cleaned' : 'original'
  );
  const [currentTime, setCurrentTime] = useState(0);

  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Manual draw-on-frame state
  const [drawMode, setDrawMode] = useState(false);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setRegions(project.watermarks);
    setSelectedId(project.watermarks[0]?.id ?? null);
    setPreviewMode(project.cleanedFile ? 'cleaned' : 'original');
  }, [project.id]);

  const activeVideoUrl =
    previewMode === 'cleaned' && project.cleanedFile
      ? `/api/media/${project.id}/${project.cleanedFile}`
      : `/api/media/${project.id}/${project.originalFile}`;

  const selectedRegion = useMemo(
    () => regions.find((r) => r.id === selectedId) ?? null,
    [regions, selectedId]
  );

  const handleDetectWatermarks = async () => {
    setErrorMsg(null);
    try {
      const res = await fetch('/api/watermark/detect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id }),
      });
      const data = (await res.json()) as { jobId?: string; error?: string };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Failed to start watermark detection.');
      }

      const done = await pollJobUntilDone<{
        summary: string;
        regions: WatermarkRegion[];
        sampleFrames: SampleFrameItem[];
      }>(data.jobId, (job) => setActiveJob(job));

      setActiveJob(null);
      if (done.result) {
        setRegions(done.result.regions);
        setSelectedId(done.result.regions[0]?.id ?? null);
        setSampleFrames(done.result.sampleFrames ?? []);
        setDetectionSummary(done.result.summary);
        setPreviewMode('original');
        onProjectUpdated({
          ...project,
          watermarks: done.result.regions,
        });
      }
    } catch (err) {
      setActiveJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'Watermark detection failed.');
    }
  };

  const handleRemoveWatermarks = async () => {
    setErrorMsg(null);
    const enabledCount = regions.filter((r) => r.enabled).length;
    if (enabledCount === 0) {
      setErrorMsg('Enable or add at least one watermark region to remove.');
      return;
    }

    try {
      const res = await fetch('/api/watermark/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          regions,
        }),
      });
      const data = (await res.json()) as { jobId?: string; error?: string };
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Unable to start watermark removal.');
      }

      const done = await pollJobUntilDone<{
        cleanedFile: string;
        downloadUrl: string;
      }>(data.jobId, (job) => setActiveJob(job));

      setActiveJob(null);
      if (done.result?.cleanedFile) {
        const updated: ProjectRecord = {
          ...project,
          watermarks: regions,
          cleanedFile: done.result.cleanedFile,
        };
        onProjectUpdated(updated);
        setPreviewMode('cleaned');
      }
    } catch (err) {
      setActiveJob(null);
      setErrorMsg(err instanceof Error ? err.message : 'Watermark removal failed.');
    }
  };

  const addManualStaticRegion = (
    xPct = 80,
    yPct = 84,
    widthPct = 16,
    heightPct = 10
  ) => {
    const newRegion: WatermarkRegion = {
      id: `manual_${Date.now()}`,
      label: `Custom Region ${regions.length + 1}`,
      watermarkType: 'static',
      confidence: 1,
      enabled: true,
      keyframes: [
        {
          timestamp: 0,
          xPct: Number(xPct.toFixed(1)),
          yPct: Number(yPct.toFixed(1)),
          widthPct: Number(widthPct.toFixed(1)),
          heightPct: Number(heightPct.toFixed(1)),
          visible: true,
        },
      ],
    };
    const next = [...regions, newRegion];
    setRegions(next);
    setSelectedId(newRegion.id);
    setPreviewMode('original');
  };

  const updateRegionCoords = (
    regionId: string,
    patch: Partial<{ xPct: number; yPct: number; widthPct: number; heightPct: number }>
  ) => {
    setRegions((prev) =>
      prev.map((r) => {
        if (r.id !== regionId) return r;
        // Shift all keyframes by delta if moving, or update first keyframe if static
        const first = r.keyframes[0];
        if (!first) return r;
        const dx = patch.xPct !== undefined ? patch.xPct - first.xPct : 0;
        const dy = patch.yPct !== undefined ? patch.yPct - first.yPct : 0;
        const dw = patch.widthPct !== undefined ? patch.widthPct - first.widthPct : 0;
        const dh = patch.heightPct !== undefined ? patch.heightPct - first.heightPct : 0;
        return {
          ...r,
          keyframes: r.keyframes.map((kf) => ({
            ...kf,
            xPct: Math.max(0, Math.min(96, Number((kf.xPct + dx).toFixed(1)))),
            yPct: Math.max(0, Math.min(96, Number((kf.yPct + dy).toFixed(1)))),
            widthPct: Math.max(2, Math.min(80, Number((kf.widthPct + dw).toFixed(1)))),
            heightPct: Math.max(2, Math.min(80, Number((kf.heightPct + dh).toFixed(1)))),
          })),
        };
      })
    );
  };

  const jumpToTimestamp = (sec: number) => {
    if (videoRef.current) {
      videoRef.current.currentTime = sec;
      setCurrentTime(sec);
    }
  };

  const getRelativePct = (clientX: number, clientY: number) => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    const x = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    const y = Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100));
    return { x, y };
  };

  const isBusy = activeJob !== null;

  if (!project.hasLocalMedia) {
    return (
      <div className="max-w-[1440px] mx-auto px-6 py-10">
        <div className="rounded-xl border border-[#222733] bg-[#12151C] p-8 text-center max-w-xl mx-auto">
          <h2 className="text-lg font-semibold text-slate-100">
            Upload a Video File for Watermark Removal
          </h2>
          <p className="mt-2 text-sm text-slate-400">
            This project was imported as a YouTube analysis link. Switch to the Viral Clip Generator tab, or click Import / Load New Video above to upload your MP4/MOV file directly for pixel-level watermark removal.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6">
      {errorMsg && (
        <div
          role="alert"
          className="mb-5 flex items-start gap-3 rounded-lg border border-red-500/40 bg-red-950/30 px-4 py-3 text-sm text-red-200"
        >
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Video Monitor & Keyframe Strip */}
        <div className="lg:col-span-8 flex flex-col gap-4">
          <div className="rounded-xl border border-[#222733] bg-[#12151C] overflow-hidden">
            {/* Monitor Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3 border-b border-[#222733]">
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
                  <button
                    type="button"
                    onClick={() => setPreviewMode('original')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      previewMode === 'original'
                        ? 'bg-[#1F2533] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Original + Tracking Box
                  </button>
                  <button
                    type="button"
                    disabled={!project.cleanedFile}
                    onClick={() => setPreviewMode('cleaned')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      previewMode === 'cleaned'
                        ? 'bg-[#16A34A] text-white'
                        : project.cleanedFile
                          ? 'text-slate-400 hover:text-slate-200'
                          : 'text-slate-600 cursor-not-allowed'
                    }`}
                  >
                    Watermark-Free Result
                  </button>
                </div>
                <span className="font-mono text-xs tabular-nums text-slate-400">
                  {formatTimecode(currentTime)} / {formatTimecode(project.metadata.durationSec)}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={previewMode === 'cleaned' || isBusy}
                  onClick={() => setDrawMode((v) => !v)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap shrink-0 ${
                    drawMode
                      ? 'border-[#F97316] bg-[#F97316]/15 text-[#FB923C]'
                      : 'border-[#272D3D] bg-[#0B0D11] text-slate-300 hover:border-slate-500 disabled:opacity-40'
                  }`}
                >
                  <Crosshair className="w-3.5 h-3.5" />
                  {drawMode ? 'Drag Box on Video' : 'Draw Mask'}
                </button>

                {project.cleanedFile && (
                  <a
                    href={`/api/media/${project.id}/${project.cleanedFile}?download=1`}
                    download
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download Clean Video
                  </a>
                )}
              </div>
            </div>

            {/* Video Stage */}
            <div className="bg-[#07080B] flex items-center justify-center p-4 min-h-[380px]">
              <div
                ref={overlayRef}
                className={`relative inline-flex select-none ${
                  drawMode && previewMode === 'original' ? 'cursor-crosshair' : ''
                }`}
                onMouseDown={(e) => {
                  if (!drawMode || previewMode !== 'original') return;
                  const pt = getRelativePct(e.clientX, e.clientY);
                  setDragStart(pt);
                  setDragCurrent(pt);
                }}
                onMouseMove={(e) => {
                  if (!drawMode || !dragStart) return;
                  setDragCurrent(getRelativePct(e.clientX, e.clientY));
                }}
                onMouseUp={() => {
                  if (!drawMode || !dragStart || !dragCurrent) return;
                  const xPct = Math.min(dragStart.x, dragCurrent.x);
                  const yPct = Math.min(dragStart.y, dragCurrent.y);
                  const wPct = Math.abs(dragCurrent.x - dragStart.x);
                  const hPct = Math.abs(dragCurrent.y - dragStart.y);
                  setDragStart(null);
                  setDragCurrent(null);
                  setDrawMode(false);
                  if (wPct >= 2 && hPct >= 2) {
                    addManualStaticRegion(xPct, yPct, wPct, hPct);
                  }
                }}
              >
                <video
                  ref={videoRef}
                  key={activeVideoUrl}
                  src={activeVideoUrl}
                  controls={!drawMode}
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                  className="max-h-[500px] w-auto max-w-full block rounded"
                />

                {/* Real-time Watermark Tracking Boxes */}
                {previewMode === 'original' &&
                  regions.map((region) => {
                    if (!region.enabled) return null;
                    const box = interpolateWatermarkAtTime(region, currentTime);
                    if (!box) return null;
                    const isSelected = region.id === selectedId;
                    return (
                      <div
                        key={region.id}
                        style={{
                          left: `${box.xPct}%`,
                          top: `${box.yPct}%`,
                          width: `${box.widthPct}%`,
                          height: `${box.heightPct}%`,
                        }}
                        className={`absolute pointer-events-none rounded-sm border-2 transition-[left,top,width,height] duration-75 ${
                          isSelected
                            ? 'border-[#F97316] bg-[#F97316]/20'
                            : 'border-amber-400/80 bg-amber-400/10'
                        }`}
                      >
                        <span className="absolute -top-5 left-0 px-1.5 py-0.5 rounded bg-[#0B0D11]/90 text-[10px] font-medium text-slate-100 whitespace-nowrap">
                          {region.label}
                        </span>
                      </div>
                    );
                  })}

                {/* Live Drag Box Preview */}
                {drawMode && dragStart && dragCurrent && (
                  <div
                    style={{
                      left: `${Math.min(dragStart.x, dragCurrent.x)}%`,
                      top: `${Math.min(dragStart.y, dragCurrent.y)}%`,
                      width: `${Math.abs(dragCurrent.x - dragStart.x)}%`,
                      height: `${Math.abs(dragCurrent.y - dragStart.y)}%`,
                    }}
                    className="absolute pointer-events-none border-2 border-dashed border-[#F97316] bg-[#F97316]/20"
                  />
                )}
              </div>
            </div>
          </div>

          {/* Sampled Keyframes Strip */}
          {sampleFrames.length > 0 && (
            <div className="rounded-xl border border-[#222733] bg-[#12151C] p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-slate-300">
                  Analyzed Timeline Frames
                </h3>
                <span className="text-xs text-slate-500">
                  Click any frame to jump video and inspect watermark tracking
                </span>
              </div>
              <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-8 gap-2">
                {sampleFrames.map((f, idx) => (
                  <button
                    key={f.url}
                    type="button"
                    onClick={() => {
                      setPreviewMode('original');
                      jumpToTimestamp(f.timestamp);
                    }}
                    className="group relative rounded overflow-hidden border border-[#272D3D] hover:border-[#F97316] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] bg-[#0B0D11]"
                  >
                    <img
                      src={f.url}
                      alt={`Sampled frame ${idx + 1} at ${formatTimecode(f.timestamp)}`}
                      referrerPolicy="no-referrer"
                      className="w-full aspect-video object-cover"
                    />
                    <span className="block py-1 text-[11px] font-mono tabular-nums text-slate-300 group-hover:text-white">
                      {formatTimecode(f.timestamp)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right: AI Detection & Removal Controls */}
        <aside className="lg:col-span-4 rounded-xl border border-[#222733] bg-[#12151C] p-5 flex flex-col gap-5">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Watermark Detection & Removal
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Scan frames to locate Gemini, platform, or moving watermarks, or draw a box manually. Pixels are rebuilt using texture-matched background synthesis with original resolution and audio preserved.
            </p>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={handleDetectWatermarks}
              className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg bg-[#1E2432] hover:bg-[#283042] border border-[#313A4F] disabled:opacity-50 text-xs font-medium text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              <ScanSearch className="w-4 h-4 text-[#FB923C]" />
              {regions.length > 0 ? 'Re-scan Video' : 'Auto-Detect Watermarks'}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => addManualStaticRegion()}
              title="Add custom region"
              className="inline-flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg bg-[#0B0D11] hover:bg-[#191E2A] border border-[#272D3D] disabled:opacity-50 text-xs font-medium text-slate-300 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              Add Box
            </button>
          </div>

          {activeJob && (
            <div className="rounded-lg border border-[#2D3446] bg-[#0B0D11] p-3.5">
              <div className="flex items-center justify-between text-xs mb-2">
                <span className="text-slate-200 truncate pr-2">{activeJob.stage}</span>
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

          {detectionSummary && !activeJob && (
            <p className="text-xs leading-relaxed text-slate-300 pb-3 border-b border-[#222733]">
              {detectionSummary}
            </p>
          )}

          {/* Detected Regions List */}
          <div className="space-y-2.5 max-h-[300px] overflow-y-auto pr-1">
            {regions.length === 0 ? (
              <div className="rounded-lg border border-[#222733] bg-[#0B0D11]/60 p-4 text-center">
                <p className="text-xs text-slate-400">
                  No watermark regions queued yet. Run Auto-Detect Watermarks or draw a custom mask box on the video.
                </p>
              </div>
            ) : (
              regions.map((region) => {
                const isSelected = region.id === selectedId;
                return (
                  <div
                    key={region.id}
                    onClick={() => setSelectedId(region.id)}
                    className={`rounded-lg border p-3 transition-colors cursor-pointer ${
                      isSelected
                        ? 'border-[#F97316]/70 bg-[#1A1F2B]'
                        : 'border-[#222733] bg-[#0B0D11]/70 hover:border-[#343C50]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-100 truncate">
                        {region.label}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRegions((prev) =>
                              prev.map((r) =>
                                r.id === region.id ? { ...r, enabled: !r.enabled } : r
                              )
                            );
                          }}
                          aria-label={region.enabled ? 'Disable region' : 'Enable region'}
                          className="p-1.5 rounded hover:bg-[#252C3D] text-slate-300"
                        >
                          {region.enabled ? (
                            <Eye className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5 text-slate-500" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = regions.filter((r) => r.id !== region.id);
                            setRegions(next);
                            if (selectedId === region.id) {
                              setSelectedId(next[0]?.id ?? null);
                            }
                          }}
                          aria-label="Remove region"
                          className="p-1.5 rounded hover:bg-[#252C3D] text-slate-400 hover:text-red-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="mt-1.5 flex items-center gap-2 text-[11px] text-slate-400 tabular-nums">
                      <span>
                        {region.watermarkType === 'moving'
                          ? `Moving (${region.keyframes.length} keyframes)`
                          : 'Static'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{Math.round(region.confidence * 100)}% confidence</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Fine-Tune Selected Box */}
          {selectedRegion && selectedRegion.keyframes[0] && (
            <div className="pt-3 border-t border-[#222733] space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">
                  Fine-Tune Box ({selectedRegion.label})
                </span>
                <span className="font-mono text-[11px] tabular-nums text-slate-400">
                  {selectedRegion.keyframes[0].widthPct}% × {selectedRegion.keyframes[0].heightPct}%
                </span>
              </div>
              <div className="grid grid-cols-2 gap-3 text-[11px]">
                <label className="block text-slate-400">
                  X Position ({selectedRegion.keyframes[0].xPct}%)
                  <input
                    type="range"
                    min={0}
                    max={94}
                    step={0.5}
                    value={selectedRegion.keyframes[0].xPct}
                    onChange={(e) =>
                      updateRegionCoords(selectedRegion.id, {
                        xPct: Number(e.target.value),
                      })
                    }
                    className="w-full accent-[#F97316] mt-1"
                  />
                </label>
                <label className="block text-slate-400">
                  Y Position ({selectedRegion.keyframes[0].yPct}%)
                  <input
                    type="range"
                    min={0}
                    max={94}
                    step={0.5}
                    value={selectedRegion.keyframes[0].yPct}
                    onChange={(e) =>
                      updateRegionCoords(selectedRegion.id, {
                        yPct: Number(e.target.value),
                      })
                    }
                    className="w-full accent-[#F97316] mt-1"
                  />
                </label>
                <label className="block text-slate-400">
                  Width ({selectedRegion.keyframes[0].widthPct}%)
                  <input
                    type="range"
                    min={2}
                    max={60}
                    step={0.5}
                    value={selectedRegion.keyframes[0].widthPct}
                    onChange={(e) =>
                      updateRegionCoords(selectedRegion.id, {
                        widthPct: Number(e.target.value),
                      })
                    }
                    className="w-full accent-[#F97316] mt-1"
                  />
                </label>
                <label className="block text-slate-400">
                  Height ({selectedRegion.keyframes[0].heightPct}%)
                  <input
                    type="range"
                    min={2}
                    max={50}
                    step={0.5}
                    value={selectedRegion.keyframes[0].heightPct}
                    onChange={(e) =>
                      updateRegionCoords(selectedRegion.id, {
                        heightPct: Number(e.target.value),
                      })
                    }
                    className="w-full accent-[#F97316] mt-1"
                  />
                </label>
              </div>
            </div>
          )}

          {/* Process Action */}
          <div className="pt-3 border-t border-[#222733]">
            <button
              type="button"
              disabled={isBusy || regions.filter((r) => r.enabled).length === 0}
              onClick={handleRemoveWatermarks}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0"
            >
              <Eraser className="w-4 h-4" />
              Remove Watermarks & Render MP4
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
};
