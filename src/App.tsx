import React, { lazy, Suspense } from 'react';
import { AppProvider, useApp } from './context/AppContext.js';
import { Layout } from './components/Layout.js';
import { LoginPage } from './pages/LoginPage.js';
const OverviewPage = lazy(() => import('./pages/OverviewPage.js').then((m) => ({ default: m.OverviewPage })));
const InsightsHubPage = lazy(() => import('./pages/HubPages.js').then((m) => ({ default: m.InsightsHubPage })));
const GatewaysHubPage = lazy(() => import('./pages/HubPages.js').then((m) => ({ default: m.GatewaysHubPage })));
const RegistryHubPage = lazy(() => import('./pages/HubPages.js').then((m) => ({ default: m.RegistryHubPage })));
const HistoryHubPage = lazy(() => import('./pages/HubPages.js').then((m) => ({ default: m.HistoryHubPage })));
const LiveTrackingPage = lazy(() => import('./pages/LiveTrackingPage.js').then((m) => ({ default: m.LiveTrackingPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage.js').then((m) => ({ default: m.ReportsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })));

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
    case 'forecast-performance':
    case 'demo2-intelligence':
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

class PageLoadBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="space-y-3 p-6 text-sm text-slate-700" role="alert">
        <p>This page could not load.</p>
        <button type="button" className="font-semibold underline" onClick={() => window.location.reload()}>
          Reload workspace
        </button>
      </div>
    );
  }
}

const RootShell: React.FC = () => {
  const { user, authLoading, activePage } = useApp();

  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#F5F4FB] text-slate-600 flex items-center justify-center text-sm">
        Verifying operator session...
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  return (
    <Layout>
      <PageLoadBoundary key={activePage}>
        <Suspense fallback={<p role="status" className="p-6 text-sm text-slate-600">Loading page…</p>}>
          <ActiveView />
        </Suspense>
      </PageLoadBoundary>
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
