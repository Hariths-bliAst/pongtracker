import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Landing } from '../pages/Landing';
import { RecordPage } from '../pages/RecordPage';
import { ReplayDashboard } from '../pages/ReplayDashboard';

export function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/record" element={<RecordPage />} />
        <Route path="/replay" element={<ReplayDashboard />} />
        {/* Friendly legacy aliases */}
        <Route path="/dashboard" element={<Navigate to="/replay" replace />} />
        <Route path="/camera" element={<Navigate to="/record" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
}
