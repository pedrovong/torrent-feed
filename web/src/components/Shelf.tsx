import type { ListItem } from '../api';
import { subtitle, tint, toCards } from '../lib';
import { openItem, type Screen } from '../nav';
import { LazyImage } from './Art';

/** Sideways row of wide artwork cards. Skips anything without artwork, and everything NSFW. */
export function Shelf({ title, items, screen, max = 10 }: { title: string; items: ListItem[]; screen: Screen; max?: number }) {
  const seen = new Set<string>();
  const cards = toCards(items.filter((i) => i.poster && !i.nsfw))
    .filter(({ lead }) => !seen.has(lead.name) && seen.add(lead.name)) // one card per show, not per episode
    .slice(0, max);
  if (cards.length < 3) return null;
  return (
    <section className="shelf">
      <h2 className="day">{title}</h2>
      <div className="shelf-scroll">
        {cards.map(({ lead }) => (
          <button key={lead.id} className="shelf-card" style={tint(lead)} onClick={() => openItem(screen, lead.id)}>
            {lead.backdrop ? (
              <LazyImage path={lead.backdrop} className="shelf-bg" />
            ) : (
              <>
                <LazyImage path={lead.poster!} className="shelf-bg blurred" />
                <LazyImage path={lead.poster!} className="shelf-poster" />
              </>
            )}
            <span className="shelf-text">
              <span className="shelf-title">{lead.name}</span>
              <span className="shelf-sub">{[subtitle(lead), `${lead.seeders.toLocaleString()} seeders`].filter(Boolean).join(' · ')}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
