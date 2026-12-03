import type { JobRecord, WatermarkKeyframe, WatermarkRegion } from '../types';

export function formatTimecode(totalSec: number): string {
  const clamped = Math.max(0, totalSec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  if (h > 0) {
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s
      .toString()
      .padStart(2, '0')}`;
  }
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
}

export function interpolateWatermarkAtTime(
  region: WatermarkRegion,
  timeSec: number
): WatermarkKeyframe | null {
  const kfs = region.keyframes;
  if (!kfs || kfs.length === 0) return null;
  if (kfs.length === 1) return kfs[0].visible ? kfs[0] : null;

  if (timeSec <= kfs[0].timestamp) {
    return kfs[0].visible ? kfs[0] : null;
  }
  const last = kfs[kfs.length - 1];
  if (timeSec >= last.timestamp) {
    return last.visible ? last : null;
  }

  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (timeSec >= a.timestamp && timeSec <= b.timestamp) {
      if (!a.visible && !b.visible) return null;
      if (!a.visible) return timeSec > (a.timestamp + b.timestamp) / 2 ? b : null;
      if (!b.visible) return timeSec < (a.timestamp + b.timestamp) / 2 ? a : null;

      const jumpDist = Math.hypot(b.xPct - a.xPct, b.yPct - a.yPct);
      if (jumpDist > 22) {
        return timeSec < (a.timestamp + b.timestamp) / 2 ? a : b;
      }

      const span = Math.max(0.001, b.timestamp - a.timestamp);
      const t = (timeSec - a.timestamp) / span;
      return {
        timestamp: timeSec,
        xPct: a.xPct + (b.xPct - a.xPct) * t,
        yPct: a.yPct + (b.yPct - a.yPct) * t,
        widthPct: a.widthPct + (b.widthPct - a.widthPct) * t,
        heightPct: a.heightPct + (b.heightPct - a.heightPct) * t,
        visible: true,
      };
    }
  }

  return null;
}

export async function pollJobUntilDone<T = unknown>(
  jobId: string,
  onUpdate: (job: JobRecord<T>) => void,
  intervalMs = 900
): Promise<JobRecord<T>> {
  let consecutiveNetworkErrors = 0;

  while (true) {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Job polling failed (${res.status})`);
      }
      consecutiveNetworkErrors = 0;
      const data = (await res.json()) as { job: JobRecord<T> };
      onUpdate(data.job);

      if (data.job.status === 'completed') {
        return data.job;
      }
      if (data.job.status === 'failed') {
        throw new Error(data.job.error || 'Processing job failed.');
      }
    } catch (err) {
      const isNetworkErr =
        err instanceof TypeError ||
        (err instanceof Error &&
          (err.message.includes('fetch') || err.message.includes('network')));
      if (isNetworkErr && consecutiveNetworkErrors < 6) {
        consecutiveNetworkErrors++;
        await new Promise((r) => setTimeout(r, intervalMs * 1.5));
        continue;
      }
      throw err;
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
