import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { Color } from '../core/types.ts';
import { allieWebClient } from './allieWeb.ts';

export interface AllieModelStatus {
  available: boolean;
  hasModel: boolean;
  fileName?: string;
  sizeBytes?: number;
  modelSha256?: string;
  layers?: number;
  width?: number;
}

export interface AllieUploadProgress {
  bytesCopied: number;
  totalBytes: number;
  percent: number;
}

export interface AllieInstallResult {
  cancelled: boolean;
  installed?: boolean;
  fileName?: string;
  sizeBytes?: number;
  modelSha256?: string;
}

export interface AlliePlayResult {
  move: string;
  thinkTimeSec: number;
  wdl?: [number, number, number];
  elapsedMs: number;
}

interface AllieNativePlugin {
  getModelStatus(): Promise<AllieModelStatus>;
  pickAndInstallModel(): Promise<AllieInstallResult>;
  removeModel(): Promise<{ removed: boolean }>;
  playMove(options: {
    moves: string[];
    whiteElo: number;
    blackElo: number;
    baseSec: number | null;
    incSec: number | null;
    clocksSec: (number | null)[];
    temperature: number;
    botSide: Color;
  }): Promise<AlliePlayResult>;
  scoreCandidates(options: {
    moves: string[];
    whiteElo: number;
    blackElo: number;
    candidates: string[];
    botSide: Color;
  }): Promise<{ scores: Record<string, number> }>;
  addListener(
    eventName: 'allieUploadProgress',
    listener: (progress: AllieUploadProgress) => void,
  ): Promise<PluginListenerHandle>;
}

const AllieNative = registerPlugin<AllieNativePlugin>('AllieNative');

export function isAndroidAllieHost(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export async function getAllieModelStatus(): Promise<AllieModelStatus> {
  if (isAndroidAllieHost()) {
    try {
      return await AllieNative.getModelStatus();
    } catch {
      return { available: false, hasModel: false };
    }
  }
  return allieWebClient.getModelStatus();
}

export async function pickAndInstallAllieModel(
  onProgress?: (p: AllieUploadProgress) => void,
): Promise<AllieInstallResult> {
  if (!isAndroidAllieHost()) {
    throw new Error('Use installAllieModelFile(file) on Web/PWA.');
  }
  let handle: PluginListenerHandle | null = null;
  if (onProgress) {
    handle = await AllieNative.addListener('allieUploadProgress', onProgress);
  }
  try {
    return await AllieNative.pickAndInstallModel();
  } finally {
    if (handle) {
      await handle.remove();
    }
  }
}

export async function installAllieModelFile(
  file: File,
  onProgress?: (p: AllieUploadProgress) => void,
): Promise<AllieInstallResult> {
  return allieWebClient.installModelFile(file, onProgress);
}

export async function removeAllieModel(): Promise<void> {
  if (isAndroidAllieHost()) {
    await AllieNative.removeModel();
    return;
  }
  await allieWebClient.removeModel();
}

export async function pickAllieOpponentMove(params: {
  movesUci: string[];
  whiteElo: number;
  blackElo: number;
  baseSec: number | null;
  incSec: number | null;
  moveClocksMs: (number | null)[];
  botSide: Color;
  temperature?: number;
}): Promise<{
  moveUci: string;
  targetThinkMs: number;
  elapsedMs: number;
  wdl?: [number, number, number];
}> {
  const clocksSec = params.moveClocksMs.map((ms) =>
    ms === null ? null : Math.max(0, Math.round(ms / 1000)),
  );
  const payload = {
    moves: params.movesUci,
    whiteElo: params.whiteElo,
    blackElo: params.blackElo,
    baseSec: params.baseSec,
    incSec: params.incSec,
    clocksSec,
    temperature: params.temperature ?? 1.0,
    botSide: params.botSide,
  };
  const res = isAndroidAllieHost()
    ? await AllieNative.playMove(payload)
    : await allieWebClient.playMove(payload);

  const targetThinkMs =
    params.baseSec === null
      ? Math.round(450 + Math.random() * 200)
      : Math.round(Math.max(300, Math.min(8000, res.thinkTimeSec * 1000)));
  return {
    moveUci: res.move,
    targetThinkMs,
    elapsedMs: res.elapsedMs,
    wdl: res.wdl,
  };
}

/**
 * Score candidate UCI moves using Allie 2.2 human log-probabilities if installed.
 * Silently returns null if Allie 2.2 is unavailable or no model is loaded.
 */
export async function scoreAllieCandidates(params: {
  movesUci: string[];
  whiteElo: number;
  blackElo: number;
  candidates: string[];
  botSide: Color;
}): Promise<Record<string, number> | null> {
  if (params.candidates.length === 0) return null;
  try {
    const status = await getAllieModelStatus();
    if (!status.available || !status.hasModel) return null;
    const payload = {
      moves: params.movesUci,
      whiteElo: params.whiteElo,
      blackElo: params.blackElo,
      candidates: params.candidates,
      botSide: params.botSide,
    };
    const res = isAndroidAllieHost()
      ? await AllieNative.scoreCandidates(payload)
      : await allieWebClient.scoreCandidates(payload);
    return res.scores ?? null;
  } catch {
    return null;
  }
}
