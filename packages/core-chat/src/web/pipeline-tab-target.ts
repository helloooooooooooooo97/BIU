export interface PipelineTabTargetHint {
  rootAgentId?: string
  loopRunId?: string
  iteration?: number
}

const targetsByPane = new Map<string, PipelineTabTargetHint>()

export function setPipelineTabTarget(paneId: string, hint: PipelineTabTargetHint) {
  if (!paneId) return
  targetsByPane.set(paneId, { ...hint })
}

export function getPipelineTabTarget(paneId: string): PipelineTabTargetHint | undefined {
  return targetsByPane.get(paneId)
}
