import type { ReactElement } from 'react';
import { useState } from 'react';
import { RouterProvider, createBrowserRouter } from 'react-router-dom';

import { Shell } from './layouts/Shell/Shell';
import { HomePage } from '../features/home';
import { CreatePage } from '../features/create/ui/CreatePage';
import { ProjectsPage } from '../features/projects/ui/ProjectsPage';
import { ProjectWorkspace } from '../features/projects/ui/ProjectWorkspace';
import { AssetsPage } from '../features/assets/ui/AssetsPage';
import { SpeechProbePage } from '../features/speech/ui/SpeechProbePage';
import { TranscriptPage } from '../features/transcript/ui/TranscriptPage';
import { StudioPage } from '../features/studio/ui/StudioPage';
import { SettingsPage } from '../features/settings/ui/SettingsPage';
import { ThreeDPage } from '../features/threed/ui/ThreeDPage';
import { VideoPage } from '../features/video/ui/VideoPage';
import { PackerApp } from '../modes/packer/PackerApp';

type AppMode = 'packer' | 'studio';

function getInitialMode(): AppMode {
  try {
    const stored = localStorage.getItem('app-mode');
    if (stored === 'studio' || stored === 'packer') return stored;
  } catch { /* ignore */ }
  return 'packer';
}

const router = createBrowserRouter([
  {
    path: '/',
    element: <Shell />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/create', element: <CreatePage /> },
      { path: '/threed', element: <ThreeDPage /> },
      { path: '/video', element: <VideoPage /> },
      { path: '/text', element: <TranscriptPage /> },
      { path: '/projects', element: <ProjectsPage /> },
      { path: '/projects/:projectId', element: <ProjectWorkspace /> },
      { path: '/assets', element: <AssetsPage /> },
      { path: '/speech', element: <SpeechProbePage /> },
      { path: '/studio', element: <StudioPage /> },
      { path: '/settings', element: <SettingsPage /> },
    ],
  },
]);

/**
 * Application root.
 *
 * Renders either the simplified Content Packer or the full Creative Studio.
 * The choice is persisted in localStorage so it survives reloads.
 */
export function App(): ReactElement {
  const [mode, setMode] = useState<AppMode>(getInitialMode);

  const switchMode = (next: AppMode) => {
    try { localStorage.setItem('app-mode', next); } catch { /* ignore */ }
    setMode(next);
  };

  if (mode === 'packer') {
    return <PackerApp onSwitchToStudio={() => switchMode('studio')} />;
  }

  return <RouterProvider router={router} />;
}
