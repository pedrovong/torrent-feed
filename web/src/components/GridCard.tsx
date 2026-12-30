import { memo } from 'react';
import { badges, formatAge, formatSize, subtitle, tint } from '../lib';
import { Poster } from './Art';
import { SentTag, sentClass, sentDetail } from './Downloads';
import { Icon } from './Icon';
import { Seeders, type CardProps } from './SwipeRow';

/** Poster card for wide screens, where buttons replace the swipes. */
export const GridCard = memo(function GridCard({ card, progress, onOpen, onSend, onHide }: CardProps) {
  const item = card.lead;
  const sent = item.state === 'sent';
  return (
    <article className={`grid-card${sentClass(sent, progress)}`} style={tint(item)}>
      <button className="grid-open" onClick={() => onOpen(card)} aria-label={`${item.name} ${subtitle(item) ?? ''}`}>
        <Poster item={item} titled />
      </button>
      <div className="grid-top">{sent ? <SentTag progress={progress} /> : <Seeders n={item.seeders} />}</div>
      <div className="grid-actions">
        {!sent && (
          <button onClick={() => onSend(card)}>
            <Icon name="download" size={17} /> Download
          </button>
        )}
        <button className="glass" onClick={() => onHide(card)} aria-label="Hide" title="Hide">
          <Icon name="hide" size={17} />
        </button>
      </div>
      <div className="grid-text">
        <div className="row-title" title={item.title}>
          {item.name}
        </div>
        <div className="row-sub">
          {subtitle(item) && <strong>{subtitle(item)}</strong>}
          <span>{formatAge(item.published_at)}</span>
          {item.rating !== null && <span className="rating">★ {item.rating.toFixed(1)}</span>}
          {card.versions.length > 1 && <span>{card.versions.length} versions</span>}
        </div>
        {item.translation && <div className="row-en" lang="en">{item.translation}</div>}
        {item.score_reason && <div className="row-reason">{item.score_reason}</div>}
        <div className="row-meta">
          {sent ? (
            <span>{progress ? (sentDetail(progress) ?? formatSize(item.size_bytes)) : 'Sent to Transmission'}</span>
          ) : (
            <>
              {badges(item, 2).map((t) => (
                <span className="badge" key={t}>
                  {t}
                </span>
              ))}
              <span>{formatSize(item.size_bytes)}</span>
            </>
          )}
        </div>
      </div>
    </article>
  );
});
