import { Link, useParams } from 'react-router-dom';
import { TraceView } from '../components/TraceView';
import { ErrorBox, PageHeader, Spinner } from '../components/ui';
import { useApi } from '../lib/hooks';
import type { RunDetail, TraceResponse } from '../lib/types';

export function Investigation() {
  const { runId, metricId } = useParams();
  const trace = useApi<TraceResponse>(`/api/metrics/${metricId}/trace`);
  const run = useApi<RunDetail>(`/api/runs/${runId}`);
  if (trace.loading || run.loading) return <Spinner />;
  if (trace.error) return <ErrorBox error={trace.error} onRetry={trace.reload} />;
  if (!trace.data || !run.data) return null;
  return (
    <>
      <PageHeader eyebrow={<Link to={`/app/runs/${runId}`} className="hover:text-cyan">← Heatmap</Link>} title="Failure investigation" />
      <div className="max-w-5xl">
        <TraceView data={trace.data} versionId={run.data.run.version_id} />
      </div>
    </>
  );
}
