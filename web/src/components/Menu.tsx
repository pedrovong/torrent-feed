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
  current: Screen;
  onClose: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export function Menu({ open, current, onClose, onRefresh, refreshing }: MenuProps) {
  const { theme } = useConfig();
  const dark = isDark(theme);
  const tabIndex = open ? 0 : -1;

  return (
    <>
      {open && <div className="scrim clear" onClick={onClose} />}
      <div className={`menu${open ? ' open' : ''}`} role="menu" aria-hidden={!open}>
        <div className="menu-nav">
          {ITEMS.map((m) => (
            <button
              key={m.screen}
              role="menuitem"
              tabIndex={tabIndex}
              className={`menu-item${m.screen === current ? ' cur' : ''}`}
              onClick={() => {
                onClose();
                if (m.screen !== current) navigate(m.screen);
              }}
            >
              <Icon name={m.icon} />
              {m.label}
            </button>
          ))}
          <hr />
        </div>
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
    <button className="circle-btn" onClick={onClick} aria-label="Menu" aria-haspopup="menu">
      <Icon name="more" />
    </button>
  );
}

/** Links across the top on wide screens; phones use the menu. */
export function TopNav({ current }: { current: Screen }) {
  return (
    <nav className="topnav" aria-label="Main">
      <div className="topnav-in">
        <img src="/icon.svg" alt="" width={28} height={28} />
        {ITEMS.map((m) => (
          <button key={m.screen} className={m.screen === current ? 'cur' : ''} aria-current={m.screen === current ? 'page' : undefined} onClick={() => navigate(m.screen)}>
            {m.label}
          </button>
        ))}
      </div>
    </nav>
  );
}
