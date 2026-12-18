import { useCallback, useSyncExternalStore } from "react";

/**
 * Per-browser setting, on by default: use a plain `<textarea>` instead of the
 * Lexical composer on touch devices. iOS applies autocorrect/predictive text far
 * better to a native text field than to a JS-controlled contenteditable. Turning
 * it off stores "0"; an absent key (or the old opt-in "1") means on. Lives in
 * localStorage (not global settings) because it is a per-device choice.
 */
const STORAGE_KEY = "relay.nativeMobileComposer.v1";
const CHANGE_EVENT = "relay:native-mobile-composer";

function read(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

function write(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, "0");
  } catch {
    // Quota / private mode: the toggle simply won't persist.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(callback: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, callback);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, callback);
  };
}

export function useNativeMobileComposer(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, read, () => true);
  const setEnabled = useCallback((next: boolean) => write(next), []);
  return [enabled, setEnabled];
}
