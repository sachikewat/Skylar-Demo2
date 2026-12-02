import React from 'react';
import { AppProvider, useApp } from './context/AppContext.js';
import { Layout } from './components/Layout.js';
import { LoginPage } from './pages/LoginPage.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { LiveTrackingPage } from './pages/LiveTrackingPage.js';
import {
  InsightsHubPage,
  GatewaysHubPage,
  RegistryHubPage,
  HistoryHubPage,
} from './pages/HubPages.js';
import { ReportsPage } from './pages/ReportsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

const ActiveView: React.FC = () => {
  const { activePage } = useApp();

  switch (activePage) {
    case 'overview':
      return <OverviewPage />;
    case 'live-tracking':
      return <LiveTrackingPage />;
    case 'anomalies':
    case 'eta':
    case 'congestion':
      return <InsightsHubPage />;
    case 'gateways':
    case 'gateway-api':
      return <GatewaysHubPage />;
    case 'assets':
    case 'beacons':
    case 'zones':
    case 'workflows':
      return <RegistryHubPage />;
    case 'events':
    case 'explorer':
    case 'notifications':
      return <HistoryHubPage />;
    case 'reports':
      return <ReportsPage />;
    case 'settings':
      return <SettingsPage />;
    default:
      return <OverviewPage />;
  }
};

const RootShell: React.FC = () => {
  const { user, authLoading } = useApp();

  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 flex items-center justify-center text-sm">
        Verifying operator session...
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  return (
    <Layout>
      <ActiveView />
    </Layout>
  );
};

export default function App() {
  return (
    <AppProvider>
      <RootShell />
    </AppProvider>
  );
}
