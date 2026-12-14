import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { StateJournal, VerificationRecord } from '@shared/verification';
import { TraceView } from '../components/TraceView';
import { ReplayStepper, VerificationPanel } from '../components/Verification';
import { Button, ErrorBox, PageHeader, Panel, Spinner } from '../components/ui';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import type { RunDetail, TraceResponse } from '../lib/types';

interface VerificationResponse {
  verification: VerificationRecord | null;
  status: string;
  journal: StateJournal | null;
}

export function Investigation() {
  const { runId, metricId } = useParams();
  const trace = useApi<TraceResponse>(`/api/metrics/${metricId}/trace`);
  const run = useApi<RunDetail>(`/api/runs/${runId}`);
  const ver = useApi<VerificationResponse>(`/api/metrics/${metricId}/verification`);
  const [re, setRe] = useState<{ v: VerificationRecord; note: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ seq: number; n: number } | null>(null);
  if (trace.loading || run.loading) return <Spinner />;
  if (trace.error) return <ErrorBox error={trace.error} onRetry={trace.reload} />;
  if (!trace.data || !run.data) return null;
  const v = re?.v ?? ver.data?.verification ?? null;
  const passages = trace.data.passages.map((p) => ({ id: p.id, page: p.page, startLine: p.startLine, endLine: p.endLine, heading: p.headingPath.join(' › '), content: p.content }));
  return (
    <>
      <PageHeader eyebrow={<Link to={`/app/runs/${runId}`} className="hover:text-cyan">← Heatmap</Link>} title="Failure investigation" />
      <div className="max-w-5xl space-y-6">
        <VerificationPanel v={v} onSelectSeq={(seq) => setFocus({ seq, n: (focus?.n ?? 0) + 1 })} legacyNote={ver.data?.status === 'LEGACY_UNVERIFIED' ? undefined : 'Loading verification…'} />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            small
            onClick={() =>
              void api<{ verification: VerificationRecord; note: string }>(`/api/metrics/${metricId}/reverify`, { method: 'POST', body: {} }).then(
                (r) => setRe({ v: r.verification, note: r.note }),
                (e: Error) => setErr(e.message),
              )
            }
          >
            Re-verify from stored evidence
          </Button>
          <span className="text-xs text-mute">{re ? re.note : 'Re-verification reads the stored journal and trace only. It never re-runs the agent and never calls a model. Re-running is a separate, budgeted action.'}</span>
          {err && <span className="text-xs text-fail">{err}</span>}
        </div>
        <Panel title="Replay">
          <ReplayStepper focus={focus} calls={trace.data.toolCalls} journal={ver.data?.journal ?? null} verification={v} passages={passages} label="this attempt" />
        </Panel>
        <TraceView data={trace.data} versionId={run.data.run.version_id} />
      </div>
    </>
  );
}
