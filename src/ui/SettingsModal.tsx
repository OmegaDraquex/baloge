import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_GEMINI_MODEL,
  isNativeSecureStorage,
  loadApiKey,
  loadModelName,
  saveApiKey,
  saveModelName,
} from '../coach/keyStorage.ts';
import {
  type AllieModelStatus,
  type AllieUploadProgress,
  getAllieModelStatus,
  installAllieModelFile,
  isAndroidAllieHost,
  pickAndInstallAllieModel,
  removeAllieModel,
} from '../game/allieOpponent.ts';
import type { GameOpponentEngine } from '../game/types.ts';
import {
  exportBackupJson,
  importBackupJson,
  saveGameEnginePref,
} from '../puzzles/store.ts';

interface SettingsModalProps {
  open: boolean;
  engineRuntimeLabel: string;
  gameEnginePref: GameOpponentEngine;
  onGameEnginePrefChanged: (engine: GameOpponentEngine, allieStatus: AllieModelStatus) => void;
  onClose: () => void;
  onConfigChanged: () => void;
  onBackupRestored: () => Promise<void>;
}

function formatMb(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

export function SettingsModal({
  open,
  engineRuntimeLabel,
  gameEnginePref,
  onGameEnginePrefChanged,
  onClose,
  onConfigChanged,
  onBackupRestored,
}: SettingsModalProps) {
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(DEFAULT_GEMINI_MODEL);
  const [selectedEngine, setSelectedEngine] = useState<GameOpponentEngine>(gameEnginePref);
  const [allieStatus, setAllieStatus] = useState<AllieModelStatus>({
    available: false,
    hasModel: false,
  });
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<AllieUploadProgress | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allieFileInputRef = useRef<HTMLInputElement | null>(null);
  const isNative = isNativeSecureStorage();
  const isAndroidHost = isAndroidAllieHost();

  useEffect(() => {
    if (!open) return;
    setStatus(null);
    setError(null);
    setModel(loadModelName());
    setSelectedEngine(gameEnginePref);
    void loadApiKey().then(setApiKey);
    void getAllieModelStatus().then(setAllieStatus);
  }, [open, gameEnginePref]);

  if (!open) return null;

  const handleEngineToggle = async (next: GameOpponentEngine) => {
    setSelectedEngine(next);
    setStatus(null);
    setError(null);
    await saveGameEnginePref(next);
    const latestAllie = await getAllieModelStatus();
    setAllieStatus(latestAllie);
    onGameEnginePrefChanged(next, latestAllie);
  };

  const handleUploadAllie = async () => {
    if (!isAndroidHost) {
      allieFileInputRef.current?.click();
      return;
    }
    setStatus(null);
    setError(null);
    setUploading(true);
    setUploadProgress({ bytesCopied: 0, totalBytes: -1, percent: 0 });
    try {
      const res = await pickAndInstallAllieModel((p) => {
        setUploadProgress(p);
      });
      if (res.cancelled) {
        setUploading(false);
        setUploadProgress(null);
        return;
      }
      const latest = await getAllieModelStatus();
      setAllieStatus(latest);
      await saveGameEnginePref('allie');
      setSelectedEngine('allie');
      onGameEnginePrefChanged('allie', latest);
      setStatus(`Installed ${res.fileName ?? 'model.safetensors'} (${formatMb(res.sizeBytes)}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model upload failed');
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const handleWebAllieFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatus(null);
    setError(null);
    setUploading(true);
    setUploadProgress({ bytesCopied: 0, totalBytes: file.size, percent: 0 });
    try {
      const res = await installAllieModelFile(file, (p) => {
        setUploadProgress(p);
      });
      const latest = await getAllieModelStatus();
      setAllieStatus(latest);
      await saveGameEnginePref('allie');
      setSelectedEngine('allie');
      onGameEnginePrefChanged('allie', latest);
      setStatus(`Installed ${res.fileName ?? 'model.safetensors'} (${formatMb(res.sizeBytes)}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model upload failed');
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const handleRemoveAllie = async () => {
    setStatus(null);
    setError(null);
    try {
      await removeAllieModel();
      const latest = await getAllieModelStatus();
      setAllieStatus(latest);
      onGameEnginePrefChanged(selectedEngine, latest);
      setStatus('Removed Allie model file.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove model');
    }
  };

  const handleSave = async () => {
    setStatus(null);
    setError(null);
    try {
      await saveApiKey(apiKey);
      saveModelName(model);
      onConfigChanged();
      setStatus('Saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    }
  };

  const handleExport = async () => {
    setStatus(null);
    setError(null);
    try {
      const json = await exportBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `baloge-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setStatus('Exported backup (API key excluded).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatus(null);
    setError(null);
    try {
      const text = await file.text();
      const res = await importBackupJson(text);
      await onBackupRestored();
      setStatus(
        `Restored ${res.cardsImported} cards, ${res.logsImported} logs, ${res.blundersImported} blunders.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Settings"
      >
        <div className="modal-header">
          <h2 className="modal-title">Settings</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div>
          <span className="field-label">Game Opponent</span>
          <div className="segmented" role="group" aria-label="Game opponent engine">
            <button
              type="button"
              className={selectedEngine === 'stockfish' ? 'active' : ''}
              onClick={() => void handleEngineToggle('stockfish')}
              disabled={uploading}
            >
              Stockfish
            </button>
            <button
              type="button"
              className={selectedEngine === 'allie' ? 'active' : ''}
              onClick={() => void handleEngineToggle('allie')}
              disabled={uploading}
            >
              Allie 2.2
            </button>
          </div>

          {selectedEngine === 'allie' && (
            <div className="allie-box">
              {!allieStatus.available ? (
                <p className="hint-note">
                  {isAndroidHost
                    ? 'Native Allie engine binary unavailable in this build.'
                    : 'Allie 2.2 requires normal browsing mode (OPFS unavailable in Private Browsing); falls back to Stockfish.'}
                </p>
              ) : (
                <>
                  <div className="row-between">
                    <span
                      className="hint-note"
                      style={{ color: allieStatus.hasModel ? 'var(--text)' : 'var(--muted)' }}
                    >
                      {allieStatus.hasModel
                        ? `${allieStatus.fileName ?? 'model.safetensors'} (${formatMb(allieStatus.sizeBytes)})`
                        : 'No model uploaded (requires model.safetensors)'}
                    </span>
                  </div>

                  {uploading && uploadProgress && (
                    <div className="progress-wrap">
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{
                            width:
                              uploadProgress.percent >= 0
                                ? `${uploadProgress.percent}%`
                                : '45%',
                          }}
                        />
                      </div>
                      <span className="hint-note">
                        Copying model…{' '}
                        {uploadProgress.percent >= 0
                          ? `${uploadProgress.percent}%`
                          : formatMb(uploadProgress.bytesCopied)}
                      </span>
                    </div>
                  )}

                  <div className="btn-row">
                    <button
                      type="button"
                      className="pill-btn pill-secondary"
                      onClick={() => void handleUploadAllie()}
                      disabled={uploading || !allieStatus.available}
                    >
                      {allieStatus.hasModel ? 'Replace model' : 'Upload model.safetensors'}
                    </button>
                    {allieStatus.hasModel && (
                      <button
                        type="button"
                        className="pill-btn pill-danger"
                        onClick={() => void handleRemoveAllie()}
                        disabled={uploading}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  <input
                    ref={allieFileInputRef}
                    type="file"
                    accept=".safetensors,*/*"
                    style={{ display: 'none' }}
                    onChange={handleWebAllieFilePicked}
                  />
                </>
              )}
            </div>
          )}
        </div>

        <div className="divider" />

        <div>
          <label className="field-label" htmlFor="gemini-key-input">
            Gemini API Key
          </label>
          <input
            id="gemini-key-input"
            type="password"
            className="text-input"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="AIza..."
          />
          {isNative ? (
            <p className="hint-note" style={{ marginTop: 6 }}>
              Stored encrypted in Android Keystore (excluded from cloud backup).
            </p>
          ) : (
            <p className="warning-note" style={{ marginTop: 6 }}>
              Web mode stores this key in plaintext localStorage. Never included in JSON exports.
            </p>
          )}
        </div>

        <div>
          <label className="field-label" htmlFor="gemini-model-input">
            Coach Model
          </label>
          <input
            id="gemini-model-input"
            type="text"
            className="text-input"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={DEFAULT_GEMINI_MODEL}
          />
        </div>

        <button type="button" className="primary-btn" onClick={handleSave}>
          Save settings
        </button>

        <div className="divider" />

        <div className="row-between">
          <span className="field-label" style={{ margin: 0 }}>
            Engine runtime
          </span>
          <span className="runtime-pill">{engineRuntimeLabel}</span>
        </div>

        <div className="btn-row">
          <button type="button" className="pill-btn pill-secondary" onClick={handleExport}>
            Export JSON
          </button>
          <button
            type="button"
            className="pill-btn pill-secondary"
            onClick={() => fileInputRef.current?.click()}
          >
            Import JSON
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
        </div>

        {status && <p className="status-note">{status}</p>}
        {error && <p className="error-note">{error}</p>}

        <div className="divider" />

        <p className="legal-footer">
          Chess engine powered by Stockfish (GPL-3.0, isolated subprocess on Android / worker on
          web). Optional human-like opponent powered by Allie 2.2 (MIT, y0mingzhang/allie). Piece
          artwork adapted from Cburnett SVG set (CC BY-SA 3.0). Puzzle database derived from
          Lichess (CC0).
        </p>
      </div>
    </div>
  );
}
