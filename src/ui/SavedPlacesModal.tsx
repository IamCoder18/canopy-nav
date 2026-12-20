import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { LatLng } from '../geo';
import { exportSavedPlacesJson, type SavedList } from '../settings';
import { DP, R, type as T } from '../theme';
import { IconClose, IconPin, IconTrash } from '../icons';
import { focusQuietly, trapTabKey } from './focus';

export interface SavedPlacesModalProps {
  lists: SavedList[];
  onRoutePlace: (pos: LatLng, label: string) => void;
  onRemovePlace: (listId: string, placeId: string) => void;
  onCreateList: (name: string) => { list?: SavedList; error?: string } | void;
  onImportJson: (json: string) => { added: number; error?: string };
  onClose: () => void;
}

const backdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 60,
  background: 'var(--ink-scrim84, rgba(0,0,0,0.84))',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: DP.P3,
};

const cardStyle: CSSProperties = {
  width: '100%',
  maxWidth: 560,
  maxHeight: 'calc(100vh - 32px)',
  overflowY: 'auto',
  background: 'var(--surface-card, #262019)',
  color: 'var(--ink-primary, #F7F0E1)',
  borderRadius: R.R5,
  border: '1px solid var(--ink-divider, rgba(255,255,255,0.12))',
  boxShadow: 'var(--shadow-3, 0 6px 16px rgba(0,0,0,0.44), 0 12px 32px rgba(0,0,0,0.32))',
  padding: DP.P4,
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P3,
};

const headerRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: DP.P2,
};

const tabsRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: DP.P1,
};

const createRowStyle: CSSProperties = {
  display: 'flex',
  gap: DP.P1,
  alignItems: 'center',
};

const inputStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  height: 44,
  padding: `0 ${DP.P2}px`,
  borderRadius: R.R3,
  border: '1px solid var(--ink-divider, rgba(255,255,255,0.12))',
  background: 'var(--surface-raised, #322A21)',
  color: 'var(--ink-primary, #F7F0E1)',
  fontSize: 15,
};

const listWrapStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P1,
  listStyle: 'none',
  margin: 0,
  padding: 0,
};

const placeRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: DP.P1,
  background: 'var(--surface-raised, #322A21)',
  borderRadius: R.R3,
  padding: `${DP.P0}px ${DP.P1}px`,
};

const footerRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: DP.P2,
  alignItems: 'center',
  justifyContent: 'space-between',
  borderTop: '1px solid var(--ink-divider, rgba(255,255,255,0.12))',
  paddingTop: DP.P2,
};

export default function SavedPlacesModal({
  lists,
  onRoutePlace,
  onRemovePlace,
  onCreateList,
  onImportJson,
  onClose,
}: SavedPlacesModalProps) {
  const [activeId, setActiveId] = useState<string>(() => lists[0]?.id ?? 'favorites');
  const [newListName, setNewListName] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    focusQuietly(headingRef.current);
  }, []);

  const activeList = lists.find((l) => l.id === activeId) ?? lists[0];

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newListName.trim();
    if (!trimmed) return;
    const res = onCreateList(trimmed);
    if (res && res.error && !res.list) {
      setStatus(res.error);
      return;
    }
    if (res?.list) {
      setActiveId(res.list.id);
    }
    setNewListName('');
    setStatus(
      res?.error
        ? `List “${res.list?.name ?? trimmed}” created for this session (${res.error})`
        : `List “${res?.list?.name ?? trimmed}” ready.`,
    );
  };

  const handleExport = () => {
    const json = exportSavedPlacesJson(lists);
    const total = lists.reduce((n, l) => n + l.places.length, 0);
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'canopy-saved-places.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setStatus(`Exported ${total} saved place${total === 1 ? '' : 's'}.`);
    } catch {
      const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (clip?.writeText) {
        void clip.writeText(json)
          .then(() => setStatus('Copied saved places JSON to clipboard.'))
          .catch(() => setStatus('Could not copy to clipboard'));
      } else {
        setStatus('Export not supported in this browser.');
      }
    }
  };

  const handleImportFile = (file: File) => {
    void file.text().then((text) => {
      const res = onImportJson(text);
      if (res.error) {
        setStatus(res.error);
      } else {
        setStatus(`Imported ${res.added} new place${res.added === 1 ? '' : 's'}.`);
      }
    }).catch(() => {
      setStatus('Could not read the selected JSON file.');
    });
  };

  return (
    <div
      style={backdropStyle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Saved places"
        style={cardStyle}
        onKeyDown={(e) => { trapTabKey(e, e.currentTarget); }}
      >
        <div style={headerRowStyle}>
          <h2 ref={headingRef} tabIndex={-1} style={{ ...T.body1m, margin: 0 }}>
            Saved places
          </h2>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close saved places"
            onClick={onClose}
          >
            <IconClose size={22} />
          </button>
        </div>

        <div style={tabsRowStyle} role="tablist" aria-label="Saved place lists">
          {lists.map((list) => {
            const selected = activeList?.id === list.id;
            return (
              <button
                key={list.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`mode-pill ${selected ? 'on' : ''}`}
                onClick={() => setActiveId(list.id)}
              >
                {list.name} ({list.places.length})
              </button>
            );
          })}
        </div>

        <form onSubmit={handleCreate} style={createRowStyle}>
          <input
            type="text"
            value={newListName}
            onChange={(e) => setNewListName(e.target.value)}
            placeholder="New list name"
            aria-label="New list name"
            style={inputStyle}
          />
          <button type="submit" className="pill-btn" disabled={!newListName.trim()}>
            Create list
          </button>
        </form>

        {activeList && activeList.places.length === 0 ? (
          <div className="hint-card" style={{ ...T.sub2, color: 'var(--ink-secondary, #DED2BE)' }}>
            No places in “{activeList.name}” yet. Tap anywhere on the map to drop a pin and save it here.
          </div>
        ) : (
          <ul style={listWrapStyle} aria-label={activeList?.name ?? 'Saved places'}>
            {(activeList?.places ?? []).map((place) => (
              <li key={place.id} style={placeRowStyle}>
                <button
                  type="button"
                  onClick={() => onRoutePlace(place.pos, place.label)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: 'flex',
                    alignItems: 'center',
                    gap: DP.P2,
                    padding: `${DP.P1}px ${DP.P1}px`,
                    textAlign: 'left',
                    color: 'var(--ink-primary, #F7F0E1)',
                  }}
                >
                  <IconPin size={20} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ ...T.body3m, display: 'block', overflowWrap: 'anywhere' }}>
                      {place.label}
                    </span>
                    <span
                      style={{
                        ...T.sub3,
                        color: 'var(--ink-tertiary, #BCAA8F)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {place.pos[1].toFixed(4)}, {place.pos[0].toFixed(4)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove ${place.label}`}
                  onClick={() => onRemovePlace(activeList.id, place.id)}
                >
                  <IconTrash size={20} />
                </button>
              </li>
            ))}
          </ul>
        )}

        {status && (
          <div role="status" style={{ ...T.sub3, color: 'var(--ink-secondary, #DED2BE)' }}>
            {status}
          </div>
        )}

        <div style={footerRowStyle}>
          <div style={{ display: 'flex', gap: DP.P1, flexWrap: 'wrap' }}>
            <button type="button" className="pill-btn ghost" onClick={handleExport}>
              Export JSON
            </button>
            <button
              type="button"
              className="pill-btn ghost"
              onClick={() => fileRef.current?.click()}
            >
              Import JSON
            </button>
          </div>
          <button type="button" className="text-btn" onClick={onClose}>
            Done
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="visually-hidden-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleImportFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>
    </div>
  );
}
