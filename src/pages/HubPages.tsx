import React, { lazy } from 'react';
import {
  ShieldAlert,
  Clock,
  Activity,
  Router,
  Globe,
  Package,
  Radio,
  Layers,
  GitBranch,
  History,
  Database,
  Bell,
  BarChart3,
} from 'lucide-react';
import { useApp, type NavPageId } from '../context/AppContext.js';
const AnomaliesPage = lazy(() => import('./AnomaliesPage.js').then((m) => ({ default: m.AnomaliesPage })));
const EtaPage = lazy(() => import('./EtaPage.js').then((m) => ({ default: m.EtaPage })));
const CongestionPage = lazy(() => import('./CongestionPage.js').then((m) => ({ default: m.CongestionPage })));
const Demo2IntelligencePage = lazy(() => import('./Demo2IntelligencePage.js').then(m => ({ default: m.Demo2IntelligencePage })));
const ForecastPerformancePage = lazy(() => import('./ForecastPerformancePage.js').then((m) => ({ default: m.ForecastPerformancePage })));
const GatewaysPage = lazy(() => import('./GatewaysPage.js').then((m) => ({ default: m.GatewaysPage })));
const GatewayApiMonitorPage = lazy(() => import('./GatewayApiMonitorPage.js').then((m) => ({ default: m.GatewayApiMonitorPage })));
const AssetsPage = lazy(() => import('./AssetsPage.js').then((m) => ({ default: m.AssetsPage })));
const BeaconsPage = lazy(() => import('./BeaconsPage.js').then((m) => ({ default: m.BeaconsPage })));
const ZonesPage = lazy(() => import('./ZonesPage.js').then((m) => ({ default: m.ZonesPage })));
const WorkflowsPage = lazy(() => import('./WorkflowsPage.js').then((m) => ({ default: m.WorkflowsPage })));
const EventsPage = lazy(() => import('./EventsPage.js').then((m) => ({ default: m.EventsPage })));
const ExplorerPage = lazy(() => import('./ExplorerPage.js').then((m) => ({ default: m.ExplorerPage })));
const NotificationsPage = lazy(() => import('./NotificationsPage.js').then((m) => ({ default: m.NotificationsPage })));

interface TabDef {
  id: NavPageId;
  label: string;
  icon: React.FC<{ className?: string }>;
  badge?: number;
}

const HubTabBar: React.FC<{ tabs: TabDef[]; active: NavPageId; onSelect: (id: NavPageId) => void }> = ({
  tabs,
  active,
  onSelect,
}) => (
  <nav aria-label="Section navigation" className="mb-5 flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--line-soft)] bg-white p-1.5 shadow-xs">
    {tabs.map((tab) => {
      const Icon = tab.icon;
      const isSelected = active === tab.id;
      return (
        <button
          key={tab.id}
          type="button"
          onClick={() => onSelect(tab.id)}
          aria-current={isSelected ? 'page' : undefined}
          className={`inline-flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-semibold transition-colors sm:px-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
            isSelected
              ? 'bg-[#EBF6FB] text-[#09415B] ring-1 ring-inset ring-[#B6DFEF]'
              : 'text-slate-700 hover:bg-slate-100 hover:text-slate-950'
          }`}
        >
          <Icon className="w-3.5 h-3.5" />
          <span>{tab.label}</span>
          {typeof tab.badge === 'number' && tab.badge > 0 && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded-full bg-red-100 text-red-700">
              {tab.badge}
            </span>
          )}
        </button>
      );
    })}
  </nav>
);

export const InsightsHubPage: React.FC = () => {
  const { activePage, setActivePage } = useApp();
  const current: NavPageId =
    activePage === 'eta' || activePage === 'congestion' || activePage === 'forecast-performance' || activePage === 'demo2-intelligence'
      ? activePage
      : 'anomalies';

  const tabs: TabDef[] = [
    { id: 'anomalies', label: 'Workflow Anomalies', icon: ShieldAlert },
    { id: 'eta', label: 'ETA & Delays', icon: Clock },
    { id: 'congestion', label: 'Zone Congestion', icon: Activity },
    { id: 'demo2-intelligence', label: 'Demo 2 Intelligence', icon: GitBranch },
    { id: 'forecast-performance', label: 'Forecast Performance', icon: BarChart3 },
  ];

  return (
    <div>
      <HubTabBar tabs={tabs} active={current} onSelect={setActivePage} />
      {current === 'anomalies' && <AnomaliesPage />}
      {current === 'eta' && <EtaPage />}
      {current === 'congestion' && <CongestionPage />}
      {current === 'demo2-intelligence' && <Demo2IntelligencePage />}
      {current === 'forecast-performance' && <ForecastPerformancePage />}
    </div>
  );
};

export const GatewaysHubPage: React.FC = () => {
  const { activePage, setActivePage } = useApp();
  const current: NavPageId = activePage === 'gateway-api' ? 'gateway-api' : 'gateways';

  const tabs: TabDef[] = [
    { id: 'gateways', label: 'Physical Gateways', icon: Router },
    { id: 'gateway-api', label: 'REST API Monitor', icon: Globe },
  ];

  return (
    <div>
      <HubTabBar tabs={tabs} active={current} onSelect={setActivePage} />
      {current === 'gateways' && <GatewaysPage />}
      {current === 'gateway-api' && <GatewayApiMonitorPage />}
    </div>
  );
};

export const RegistryHubPage: React.FC = () => {
  const { activePage, setActivePage } = useApp();
  const current: NavPageId =
    activePage === 'beacons' || activePage === 'zones' || activePage === 'workflows'
      ? activePage
      : 'assets';

  const tabs: TabDef[] = [
    { id: 'assets', label: 'Assets (Carts / Totes)', icon: Package },
    { id: 'beacons', label: 'BLE Beacons', icon: Radio },
    { id: 'zones', label: 'Warehouse Zones', icon: Layers },
    { id: 'workflows', label: 'Expected Workflows', icon: GitBranch },
  ];

  return (
    <div>
      <HubTabBar tabs={tabs} active={current} onSelect={setActivePage} />
      {current === 'assets' && <AssetsPage />}
      {current === 'beacons' && <BeaconsPage />}
      {current === 'zones' && <ZonesPage />}
      {current === 'workflows' && <WorkflowsPage />}
    </div>
  );
};

export const HistoryHubPage: React.FC = () => {
  const { activePage, setActivePage, openAlertsCount } = useApp();
  const current: NavPageId =
    activePage === 'explorer' || activePage === 'notifications' ? activePage : 'events';

  const tabs: TabDef[] = [
    { id: 'events', label: 'Event History', icon: History },
    { id: 'explorer', label: 'Raw Telemetry (BLE)', icon: Database },
    { id: 'notifications', label: 'Alerts', icon: Bell, badge: openAlertsCount },
  ];

  return (
    <div>
      <HubTabBar tabs={tabs} active={current} onSelect={setActivePage} />
      {current === 'events' && <EventsPage />}
      {current === 'explorer' && <ExplorerPage />}
      {current === 'notifications' && <NotificationsPage />}
    </div>
  );
};
