import type { CSSProperties } from 'react';
import { scrollToTop } from '../lib';
import { navigate, useRoute, type Screen } from '../nav';
import { getConfig, isDark, updateConfig, useConfig } from '../store';
import { Icon, type IconName } from './Icon';
import { useToast } from './Toast';

const ITEMS: Array<{ screen: Screen; label: string; icon: IconName }> = [
  { screen: 'feed', label: 'Feed', icon: 'feed' },
  { screen: 'picks', label: 'Picks', icon: 'star' },
  { screen: 'search', label: 'Search', icon: 'search' },
  { screen: 'sources', label: 'Sources', icon: 'sources' },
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
 * Floating glass navigation: a tab bar between the NSFW image switch and the search button at the
 * bottom of a phone, one bar across the top on wide screens. Pressing the current tab goes back to the top.
 */
export function Nav({ current }: { current: Screen }) {
  const at = TABS.findIndex((t) => t.screen === current);
  const { itemId } = useRoute();
  const { nsfwImages } = useConfig();
  const toast = useToast();

  const toggleImages = () => {
    updateConfig({ nsfwImages: !nsfwImages });
    if (nsfwImages) return toast.show('NSFW images hidden');
    // Most lists leave NSFW items out, where the switch would seem to do nothing.
    const listed = current === 'search' || (current === 'feed' && getConfig().feedCategory === 'NSFW');
    toast.show('NSFW images shown', listed ? undefined : { label: 'Go to NSFW', run: () => (updateConfig({ feedCategory: 'NSFW' }), navigate('feed')) });
  };
  const link = (m: (typeof ITEMS)[number], className = '') => (
    <button key={m.screen} className={`${className}${m.screen === current ? ' cur' : ''}`} aria-current={m.screen === current ? 'page' : undefined} onClick={() => (m.screen === current && itemId === null ? scrollToTop() : navigate(m.screen))}>
      <Icon name={m.icon} size={22} />
      <span>{m.label}</span>
    </button>
  );
  return (
    <nav className="nav" aria-label="Main">
      <button className={`nav-round glass${nsfwImages ? ' cur' : ''}`} aria-pressed={nsfwImages} aria-label="NSFW images" title={nsfwImages ? 'Hide NSFW images' : 'Show NSFW images'} onClick={toggleImages}>
        <Icon name={nsfwImages ? 'eye' : 'hide'} size={22} />
        <span>NSFW</span>
      </button>
      <div className={`tabs glass${at < 0 ? ' none' : ''}`} style={{ '--n': TABS.length, '--at': Math.max(at, 0) } as CSSProperties}>
        {TABS.map((m) => link(m))}
      </div>
      {link(ITEMS.find((m) => m.screen === 'search')!, 'nav-round glass')}
    </nav>
  );
}
