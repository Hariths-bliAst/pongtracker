import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { CameraSender } from '../pages/CameraSender';
import { Landing } from '../pages/Landing';
import { RecordPage } from '../pages/RecordPage';
import { ReplayDashboard } from '../pages/ReplayDashboard';

export function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/camera" element={<CameraSender />} />
        <Route path="/record" element={<RecordPage />} />
        <Route path="/replay" element={<ReplayDashboard />} />
        <Route path="/dashboard" element={<ReplayDashboard />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
}
