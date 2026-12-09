import type { AppSettings } from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { api } from "./api";

export type AppSettingsPatch = Partial<AppSettings> | ((settings: AppSettings) => Partial<AppSettings>);

let pendingWrite = Promise.resolve();

/** Store a top-level settings patch and apply acknowledged writes in order. */
export function persistAppSettings(change: AppSettingsPatch): Promise<void> {
  const write = pendingWrite.then(async () => {
    const current = useAppStore.getState().settings;
    if (!current) return;
    const patch = typeof change === "function" ? change(current) : change;
    if (Object.keys(patch).length === 0) return;
    await api.setSettings(patch);
    useAppStore.setState(({ settings }) => settings ? { settings: { ...settings, ...patch } } : {});
  });
  pendingWrite = write.catch(() => undefined);
  return write;
}
