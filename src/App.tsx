import { useState } from 'react';
import { SourceIntakePanel } from './components/SourceIntakePanel';
import { WatermarkStudio } from './components/WatermarkStudio';
import { ViralClipsStudio } from './components/ViralClipsStudio';
import type { ProjectRecord } from './types';
import { formatFileSize, formatTimecode } from './utils/format';

type StudioTab = 'watermark' | 'clips';

export default function App() {
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [activeTab, setActiveTab] = useState<StudioTab>('watermark');

  const handleSelectWorkspace = (tab: StudioTab) => {
    setActiveTab(tab);
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#0B0D11] text-slate-100">
      {/* Three-Zone Top Bar Contract */}
      <header className="border-b border-[#222733] bg-[#0B0D11]">
        <div className="max-w-[1440px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single-element brand wordmark */}
          <button
            type="button"
            onClick={() => setProject(null)}
            className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 hover:opacity-90 transition-opacity"
          >
            FrameCut Studio
          </button>

          {/* Zone 2: Concise single-line navigation links */}
          <nav className="flex items-center gap-7 text-sm font-medium">
            <button
              type="button"
              onClick={() => handleSelectWorkspace('watermark')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'watermark'
                  ? 'border-[#F97316] text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Watermark Remover
            </button>
            <button
              type="button"
              onClick={() => handleSelectWorkspace('clips')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'clips'
                  ? 'border-[#F97316] text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Viral Clip Generator
            </button>
            {project && (
              <span className="hidden md:inline text-slate-500 whitespace-nowrap shrink-0 truncate max-w-[220px]">
                {project.title}
              </span>
            )}
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setProject(null)}
              className="px-4 py-2 rounded-lg bg-[#F97316] hover:bg-[#EA580C] text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0"
            >
              {project ? 'Load New Video' : 'Import Media'}
            </button>
          </div>
        </div>
      </header>

      {/* Active Source Metadata Strip (Clean unboxed typography, zero pills) */}
      {project && (
        <div className="border-b border-[#1A1F2B] bg-[#0E1117]">
          <div className="max-w-[1440px] mx-auto px-6 py-2.5 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 tabular-nums">
              <span className="font-medium text-slate-200 truncate max-w-[300px]">
                {project.title}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">
                {project.metadata.width}×{project.metadata.height}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">{project.metadata.fps} fps</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">
                {formatTimecode(project.metadata.durationSec)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {project.metadata.hasAudio
                  ? `Audio: ${project.metadata.audioCodec ?? 'AAC'}`
                  : 'No Audio Track'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">
                {formatFileSize(project.metadata.fileSizeBytes)}
              </span>
            </div>

            <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B0D11] border border-[#222733]">
              <button
                type="button"
                onClick={() => setActiveTab('watermark')}
                className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'watermark'
                    ? 'bg-[#1F2533] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Watermark Studio
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('clips')}
                className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'clips'
                    ? 'bg-[#1F2533] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Viral Clips Studio
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Workspace */}
      <main className="flex-1">
        {!project ? (
          <SourceIntakePanel
            initialMode={activeTab}
            onProjectReady={(loadedProject, targetMode) => {
              setProject(loadedProject);
              setActiveTab(targetMode);
            }}
          />
        ) : activeTab === 'watermark' ? (
          <WatermarkStudio
            project={project}
            onProjectUpdated={(updated) => setProject(updated)}
          />
        ) : (
          <ViralClipsStudio
            project={project}
            onProjectUpdated={(updated) => setProject(updated)}
          />
        )}
      </main>
    </div>
  );
}
