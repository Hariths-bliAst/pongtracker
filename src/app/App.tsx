import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { CameraSender } from '../pages/CameraSender';
import { Dashboard } from '../pages/Dashboard';
import { Landing } from '../pages/Landing';

export function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/camera" element={<CameraSender />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
}
