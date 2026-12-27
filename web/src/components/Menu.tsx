import type { CSSProperties } from 'react';
import { navigate, type Screen } from '../nav';
import { isDark, updateConfig, useConfig } from '../store';
import { Icon, type IconName } from './Icon';

const ITEMS: Array<{ screen: Screen; label: string; icon: IconName }> = [
  { screen: 'feed', label: 'Feed', icon: 'feed' },
  { screen: 'search', label: 'Search', icon: 'search' },
  { screen: 'sources', label: 'Sources', icon: 'sources' },
  { screen: 'picks', label: 'Smart picks', icon: 'star' },
  { screen: 'settings', label: 'Settings', icon: 'settings' },
];

interface MenuProps {
  open: boolean;
  onClose: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export function Menu({ open, onClose, onRefresh, refreshing }: MenuProps) {
  const { theme } = useConfig();
  const dark = isDark(theme);
  const tabIndex = open ? 0 : -1;

  return (
    <>
      {open && <div className="scrim clear" onClick={onClose} />}
      <div className={`menu glass${open ? ' open' : ''}`} role="menu" aria-hidden={!open}>
        {onRefresh && (
          <button
            role="menuitem"
            tabIndex={tabIndex}
            className="menu-item"
            disabled={refreshing}
            onClick={() => {
              onClose();
              onRefresh();
            }}
          >
            <Icon name="refresh" />
            {refreshing ? 'Refreshing…' : 'Refresh feeds'}
          </button>
        )}
        <button
          role="menuitem"
          tabIndex={tabIndex}
          className="menu-item"
          onClick={() => {
            updateConfig({ theme: dark ? 'light' : 'dark' });
            onClose();
          }}
        >
          <Icon name={dark ? 'sun' : 'moon'} />
          {dark ? 'Switch to light' : 'Switch to dark'}
        </button>
      </div>
    </>
  );
}

export function MenuButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="circle-btn glass" onClick={onClick} aria-label="Menu" aria-haspopup="menu">
      <Icon name="more" />
    </button>
  );
}

const TABS = ITEMS.filter((m) => m.screen !== 'search');

/**
 * Floating glass navigation: a tab bar with a separate search button at the bottom of a phone,
 * one bar across the top on wide screens.
 */
export function Nav({ current }: { current: Screen }) {
  const at = TABS.findIndex((t) => t.screen === current);
  const link = (m: (typeof ITEMS)[number], className = '') => (
    <button key={m.screen} className={`${className}${m.screen === current ? ' cur' : ''}`} aria-current={m.screen === current ? 'page' : undefined} onClick={() => navigate(m.screen)}>
      <Icon name={m.icon} size={22} />
      <span>{m.label}</span>
    </button>
  );
  return (
    <nav className="nav" aria-label="Main">
      <div className={`tabs glass${at < 0 ? ' none' : ''}`} style={{ '--n': TABS.length, '--at': Math.max(at, 0) } as CSSProperties}>
        {TABS.map((m) => link(m))}
      </div>
      {link(ITEMS.find((m) => m.screen === 'search')!, 'nav-search glass')}
    </nav>
  );
}
