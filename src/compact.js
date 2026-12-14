// Only project MCP responses. Keep the manager's original bookkeeping intact.
export function compactResult(name, result) {
  if (name === 'ssh_connections') {
    const { ownerSessionId, ...view } = result;
    if (view.connections) view.connections = view.connections.map(({ ownerSessionId, ...c }) => c);
    return view;
  }
  if (!['ssh_exec', 'ssh_job_output', 'ssh_job_cancel'].includes(name)) return result;

  const r = { ...result, durationMs: Math.round(result.durationMs) };
  // Preserve diagnostics: never suppress evidence of ambiguous execution,
  // including cancellation races and statuses added in the future.
  if (!['completed', 'failed', 'running'].includes(r.status) || r.error || r.cancelReason) {
    r.timing = Object.fromEntries(Object.entries(r.timing).map(([key, value]) =>
      [key, key.endsWith('Ms') && Number.isFinite(value) ? Math.round(value) : value]));
    return r;
  }
  for (const key of ['error', 'cancelReason', 'cancelScope', 'remoteTerminationVerified',
    'cancellationConfirmed', 'timing', 'truncated', 'outputMayGrow']) delete r[key];
  if (r.status === 'running') r.timing = { remoteStartConfirmed: result.timing.remoteStartConfirmed };
  if (r.status !== 'running') {
    delete r.executionMayHaveStarted;
    delete r.retrySafe;
    delete r.exitCodeSource;
  }
  if (r.commandTransport === 'exec') {
    delete r.commandTransport;
    delete r.commandBytes;
  }
  if (!r.stderr) delete r.stderr;
  if (!r.quota.low && !r.quota.warning && r.quota.remainingLogBytes > 0) delete r.quota;

  const loss = r.logLimitReached || Object.values(r.output).some(s => s.decodingLossy || s.droppedBytes || s.lossReason);
  if (!loss && !r.files && !r.hasMoreOutput) delete r.output;
  if (!r.logLimitReached) delete r.logLimitReached;
  if (!loss) delete r.retainedOutputComplete;
  // A running job may grow even when this page has drained both streams.
  if (r.outputComplete && !loss && !r.files) {
    delete r.hasMoreOutput;
    delete r.nextCursor;
  }
  return r;
}
