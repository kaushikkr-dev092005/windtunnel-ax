import { Route, Routes } from 'react-router-dom';
import { Shell } from './components/Shell';
import { Compare } from './pages/Compare';
import { ContractNew } from './pages/ContractNew';
import { ExperimentNew } from './pages/ExperimentNew';
import { ExperimentRun } from './pages/ExperimentRun';
import { PrCheckNew } from './pages/PrCheckNew';
import { PublicExperiment } from './pages/PublicExperiment';
import { TryExperiment, TryStart } from './pages/TryExperiment';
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
import { AxLab } from './pages/AxLab';
import { StudyView } from './pages/StudyView';

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/x/:token" element={<PublicExperiment />} />
      <Route path="/try" element={<TryStart />} />
      <Route path="/try/:token" element={<TryExperiment />} />
      <Route path="/app" element={<Shell />}>
        <Route index element={<Dashboard />} />
        <Route path="ingest" element={<Ingest />} />
        <Route path="contract" element={<ContractNew />} />
        <Route path="experiments/:experimentId" element={<ExperimentRun />} />
        <Route path="p/:workspaceId/experiment/new" element={<ExperimentNew />} />
        <Route path="p/:workspaceId/pr-check" element={<PrCheckNew />} />
        <Route path="p/:workspaceId" element={<Project />} />
        <Route path="p/:workspaceId/launch" element={<LaunchRun />} />
        <Route path="runs/:runId" element={<RunResults />} />
        <Route path="runs/:runId/live" element={<ControlRoom />} />
        <Route path="runs/:runId/investigate/:metricId" element={<Investigation />} />
        <Route path="versions/:versionId/repair" element={<Repair />} />
        <Route path="compare" element={<Compare />} />
        <Route path="ax" element={<AxLab />} />
        <Route path="studies/:studyId" element={<StudyView />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<div className="p-8 font-mono text-sm text-mute">Not found.</div>} />
      </Route>
      <Route path="*" element={<Landing />} />
    </Routes>
  );
}
