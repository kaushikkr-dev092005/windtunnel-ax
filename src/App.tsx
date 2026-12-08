import { Route, Routes } from 'react-router-dom';
import { Shell } from './components/Shell';
import { Compare } from './pages/Compare';
import { ControlRoom } from './pages/ControlRoom';
import { Dashboard } from './pages/Dashboard';
import { Ingest } from './pages/Ingest';
import { Investigation } from './pages/Investigation';
import { Landing } from './pages/Landing';
import { LaunchRun } from './pages/LaunchRun';
import { Project } from './pages/Project';
import { Repair } from './pages/Repair';
import { RunResults } from './pages/RunResults';
import { Settings } from './pages/Settings';

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/app" element={<Shell />}>
        <Route index element={<Dashboard />} />
        <Route path="ingest" element={<Ingest />} />
        <Route path="p/:workspaceId" element={<Project />} />
        <Route path="p/:workspaceId/launch" element={<LaunchRun />} />
        <Route path="runs/:runId" element={<RunResults />} />
        <Route path="runs/:runId/live" element={<ControlRoom />} />
        <Route path="runs/:runId/investigate/:metricId" element={<Investigation />} />
        <Route path="versions/:versionId/repair" element={<Repair />} />
        <Route path="compare" element={<Compare />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<div className="p-8 font-mono text-sm text-mute">Not found.</div>} />
      </Route>
      <Route path="*" element={<Landing />} />
    </Routes>
  );
}
