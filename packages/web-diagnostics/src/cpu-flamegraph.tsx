import type { CapturedCpuProfileBundle, DiagnosticsSnapshot } from './types.ts'

export interface DiagnosticsCpuFlamegraphTabProps {
  snapshot: DiagnosticsSnapshot
  latestBundle: CapturedCpuProfileBundle | null
  isProfiling: boolean
  onCaptureProfile: (durationSec?: number) => void | Promise<void>
  onBundleLoaded?: (bundle: CapturedCpuProfileBundle) => void
}

export function DiagnosticsCpuFlamegraphTab({
  latestBundle,
  isProfiling,
  onCaptureProfile,
}: DiagnosticsCpuFlamegraphTabProps) {
  return (
    <div className="biu-diag-section" data-testid="diag-tab-cpu-profiler">
      <div className="biu-diag-toolbar">
        <button
          type="button"
          className="biu-diag-btn is-primary"
          disabled={isProfiling}
          onClick={() => void onCaptureProfile(10)}
        >
          {isProfiling ? 'Profiling…' : 'Capture CPU Profile'}
        </button>
        {latestBundle ? <span className="biu-diag-code">{latestBundle.filename}</span> : null}
      </div>
    </div>
  )
}
