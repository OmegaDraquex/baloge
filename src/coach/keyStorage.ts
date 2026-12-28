import { Capacitor } from '@capacitor/core';
import { SecureStorage } from '@capgo/capacitor-secure-storage';

const KEY_NAME = 'gemini_api_key';
const WEB_KEY_STORAGE = 'chess_fsrs_gemini_key_v1';
const WEB_MODEL_STORAGE = 'chess_fsrs_gemini_model_v1';

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

export function isNativeSecureStorage(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export async function loadApiKey(): Promise<string> {
  if (isNativeSecureStorage()) {
    try {
      const res = await SecureStorage.get({ key: KEY_NAME });
      return res.value ?? '';
    } catch {
      return '';
    }
  }
  try {
    return window.localStorage.getItem(WEB_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export async function saveApiKey(apiKey: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (isNativeSecureStorage()) {
    if (!trimmed) {
      await SecureStorage.remove({ key: KEY_NAME });
    } else {
      await SecureStorage.set({ key: KEY_NAME, value: trimmed });
    }
    return;
  }
  try {
    if (!trimmed) {
      window.localStorage.removeItem(WEB_KEY_STORAGE);
    } else {
      window.localStorage.setItem(WEB_KEY_STORAGE, trimmed);
    }
  } catch {
    throw new Error('Could not save API key in browser storage');
  }
}

export async function clearApiKey(): Promise<void> {
  await saveApiKey('');
}

export function loadModelName(): string {
  try {
    const val = window.localStorage.getItem(WEB_MODEL_STORAGE)?.trim();
    return val || DEFAULT_GEMINI_MODEL;
  } catch {
    return DEFAULT_GEMINI_MODEL;
  }
}

export function saveModelName(model: string): void {
  const clean = model.trim() || DEFAULT_GEMINI_MODEL;
  try {
    window.localStorage.setItem(WEB_MODEL_STORAGE, clean);
  } catch {
    // Non-fatal
  }
}
