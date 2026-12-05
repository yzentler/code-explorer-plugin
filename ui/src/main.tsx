import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  useApp,
  useHostFonts,
  useHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/react';
import { App } from './App.js';
import './styles.css';
import type { HostBridge } from './types.js';

function Root() {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name: 'Code Explorer', version: '0.1.0' },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
      };
    },
  });

  useHostStyleVariables(app, hostContext ?? app?.getHostContext());
  useHostFonts(app, hostContext ?? app?.getHostContext());

  if (error) {
    return (
      <div className="ce-empty-state">
        <h1>Connection Error</h1>
        <p>{error.message}</p>
      </div>
    );
  }

  if (!isConnected || !app) {
    return (
      <div className="ce-empty-state">
        <p>Connecting to Code Explorer…</p>
      </div>
    );
  }

  return <App bridge={app as unknown as HostBridge} />;
}

createRoot(document.getElementById('root')!).render(<Root />);
