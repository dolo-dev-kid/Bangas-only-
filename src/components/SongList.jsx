// Song list — cloud + local songs by name, with New / Rename / Open /
// Delete. Presentational: the App owns the IndexedDB + cloud calls.
// `songs` is [{ name, source }] where source is 'local', 'cloud', or
// 'both'. Signed-out, only local songs show; signed-in, cloud songs
// appear too, and deleting a song deletes its cloud copy as well.

import { useState } from 'react';
import { Music, Plus, Trash2, Pencil, Check, X } from 'lucide-react';

export default function SongList({ songs, currentName, signedIn, onOpen, onNew, onRename, onDelete }) {
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState(null); // name currently being renamed
  const [editValue, setEditValue] = useState('');

  function submitNew() {
    onNew(newName.trim());
    setNewName('');
  }

  function startEdit(name) {
    setEditing(name);
    setEditValue(name);
  }

  function submitEdit() {
    if (editing && editValue.trim() && editValue.trim() !== editing) {
      onRename(editing, editValue.trim());
    }
    setEditing(null);
    setEditValue('');
  }

  function confirmDelete(name) {
    if (window.confirm(`Delete "${name}"${signedIn ? ' from this device and your Tap In cloud' : ' from this device'}? This cannot be undone.`)) {
      onDelete(name);
    }
  }

  return (
    <div className="song-list">
      <div className="song-new">
        <input
          type="text"
          placeholder="New song name…"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submitNew(); }}
          aria-label="New song name"
        />
        <button className="btn btn-gold" onClick={submitNew} title="Create a new song">
          <Plus size={15} /> New song
        </button>
      </div>
      {songs.length === 0 ? (
        <p className="empty-note">
          No songs yet. Name one above and hit New song — it autosaves on
          this device{signedIn ? ' and syncs to your Tap In cloud' : ''}.
        </p>
      ) : (
        <div className="song-rows">
          {songs.map((song) => {
            const isCurrent = song.name === currentName;
            return (
              <div key={song.name} className={`song-row ${isCurrent ? 'current' : ''}`}>
                <Music size={14} color={isCurrent ? '#d4af37' : '#9a958a'} />
                {editing === song.name ? (
                  <input
                    type="text"
                    className="song-rename-input"
                    value={editValue}
                    autoFocus
                    onChange={(e) => setEditValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitEdit();
                      if (e.key === 'Escape') { setEditing(null); setEditValue(''); }
                    }}
                    aria-label="Rename song"
                  />
                ) : (
                  <button
                    className="song-name"
                    onClick={() => { if (!isCurrent) onOpen(song.name); }}
                    title={isCurrent ? 'Open song' : `Open "${song.name}"`}
                  >
                    {song.name}
                  </button>
                )}
                <span className="song-source" title={song.source === 'cloud' ? 'Saved in your Tap In cloud' : song.source === 'both' ? 'Saved on this device and in your Tap In cloud' : 'Saved on this device only'}>
                  {song.source === 'cloud' ? 'Cloud' : song.source === 'both' ? 'Device + Cloud' : 'Device'}
                </span>
                {editing === song.name ? (
                  <>
                    <button className="icon-btn" onClick={submitEdit} title="Save new name">
                      <Check size={14} />
                    </button>
                    <button className="icon-btn" onClick={() => { setEditing(null); setEditValue(''); }} title="Cancel rename">
                      <X size={14} />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="icon-btn"
                      onClick={() => startEdit(song.name)}
                      title={`Rename "${song.name}"`}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      className="icon-btn danger"
                      onClick={() => confirmDelete(song.name)}
                      title={`Delete "${song.name}"`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!signedIn && (
        <p className="empty-note">
          Sign in with Tap In to sync your songs to the cloud and open them
          on another device. Your songs on this device are never lost by
          signing in or out.
        </p>
      )}
    </div>
  );
}
