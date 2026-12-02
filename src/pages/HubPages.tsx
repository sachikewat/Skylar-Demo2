import React from 'react';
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
} from 'lucide-react';
import { useApp, type NavPageId } from '../context/AppContext.js';
import { AnomaliesPage } from './AnomaliesPage.js';
import { EtaPage } from './EtaPage.js';
import { CongestionPage } from './CongestionPage.js';
import { GatewaysPage } from './GatewaysPage.js';
import { GatewayApiMonitorPage } from './GatewayApiMonitorPage.js';
import { AssetsPage } from './AssetsPage.js';
import { BeaconsPage } from './BeaconsPage.js';
import { ZonesPage } from './ZonesPage.js';
import { WorkflowsPage } from './WorkflowsPage.js';
import { EventsPage } from './EventsPage.js';
import { ExplorerPage } from './ExplorerPage.js';
import { NotificationsPage } from './NotificationsPage.js';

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
  <div className="mb-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-1.5">
    {tabs.map((tab) => {
      const Icon = tab.icon;
      const isSelected = active === tab.id;
      return (
        <button
          key={tab.id}
          type="button"
          onClick={() => onSelect(tab.id)}
          className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap -mb-px ${
            isSelected
              ? 'border-blue-600 text-blue-700 dark:text-blue-400 dark:border-blue-400'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Icon className="w-3.5 h-3.5" />
          <span>{tab.label}</span>
          {typeof tab.badge === 'number' && tab.badge > 0 && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded-full bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300">
              {tab.badge}
            </span>
          )}
        </button>
      );
    })}
  </div>
);

export const InsightsHubPage: React.FC = () => {
  const { activePage, setActivePage } = useApp();
  const current: NavPageId =
    activePage === 'eta' || activePage === 'congestion' ? activePage : 'anomalies';

  const tabs: TabDef[] = [
    { id: 'anomalies', label: 'Workflow Anomalies', icon: ShieldAlert },
    { id: 'eta', label: 'ETA & Delays', icon: Clock },
    { id: 'congestion', label: 'Zone Congestion (P1)', icon: Activity },
  ];

  return (
    <div>
      <HubTabBar tabs={tabs} active={current} onSelect={setActivePage} />
      {current === 'anomalies' && <AnomaliesPage />}
      {current === 'eta' && <EtaPage />}
      {current === 'congestion' && <CongestionPage />}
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
