import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  desktopApi,
  type UpdateCheckResult,
  type UpdateProgressPayload,
} from '../bridge/tauri-api';
import type { DirtyUpdateChoice } from '../components/UpdateModal';
import type { EditorWorkspaceHandle } from '../editor/EditorWorkspace';
import type { DocSessionStore } from '../store/doc-session';

interface UseAppUpdaterOptions {
  store: DocSessionStore;
  editorRef: MutableRefObject<EditorWorkspaceHandle | null>;
  licenseLocked: boolean;
  licenseLockedRef: MutableRefObject<boolean>;
  sessionRestored: boolean;
  saveAllDirtyTabs: () => Promise<boolean>;
  flushSessionNow: (opts?: {
    forClose?: boolean;
    discardAllDirty?: boolean;
    strict?: boolean;
    allowDuringLock?: boolean;
  }) => Promise<{ ok: boolean; allDirtyPersisted: boolean }>;
  showAlert: (message: string, title?: string) => Promise<void>;
  showTransientNotice: (msg: string) => void;
}

export function useAppUpdater({
  store,
  editorRef,
  licenseLocked,
  licenseLockedRef,
  sessionRestored,
  saveAllDirtyTabs,
  flushSessionNow,
  showAlert,
  showTransientNotice,
}: UseAppUpdaterOptions) {
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const updateInfoRef = useRef<UpdateCheckResult | null>(null);
  updateInfoRef.current = updateInfo;
  const autoUpdateCheckedRef = useRef(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const updateModalOpenRef = useRef(false);
  updateModalOpenRef.current = updateModalOpen;
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const updateInstallingRef = useRef(false);
  updateInstallingRef.current = updateInstalling;
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressPayload | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateCheckInFlightRef = useRef<Promise<UpdateCheckResult | null> | null>(null);

  const runUpdateCheck = useCallback(
    async (manual: boolean): Promise<UpdateCheckResult | null> => {
      if (updateInstallingRef.current) {
        if (manual) setUpdateModalOpen(true);
        return updateInfoRef.current;
      }
      if (manual && !licenseLockedRef.current) {
        showTransientNotice('正在检查更新…');
      }
      let inFlight = updateCheckInFlightRef.current;
      if (!inFlight) {
        inFlight = desktopApi.checkAppUpdate();
        updateCheckInFlightRef.current = inFlight;
      }
      try {
        const res = await inFlight;
        if (!res) return null;
        if (res.available && res.version) {
          setUpdateInfo(res);
          if (manual) {
            setUpdateError(null);
            setUpdateModalOpen(true);
          }
        } else {
          setUpdateInfo(null);
          if (manual) {
            await showAlert(`当前已是最新版本（v${res.currentVersion}）。`, '检查更新');
          }
        }
        return res;
      } catch (err) {
        if (manual) {
          await showAlert(err instanceof Error ? err.message : String(err), '检查更新失败');
        }
        return null;
      } finally {
        if (updateCheckInFlightRef.current === inFlight) {
          updateCheckInFlightRef.current = null;
        }
      }
    },
    [licenseLockedRef, showAlert, showTransientNotice],
  );

  const handleInstallUpdate = useCallback(
    async (choice: DirtyUpdateChoice): Promise<void> => {
      const info = updateInfoRef.current;
      if (!info?.available || !info.version || updateInstallingRef.current) {
        return;
      }
      const targetVersion = info.version;
      updateInstallingRef.current = true;
      setUpdateInstalling(true);
      setUpdateError(null);
      setUpdateProgress(null);
      try {
        await editorRef.current?.waitUntilSettledAndSync();

        if (choice === 'save' || (choice === 'clean' && store.getState().anyDirty)) {
          const allSaved = await saveAllDirtyTabs();
          if (!allSaved) {
            return;
          }
        }

        if (!licenseLockedRef.current) {
          let flushRes: { ok: boolean; allDirtyPersisted: boolean };
          try {
            flushRes = await flushSessionNow({
              forClose: true,
              discardAllDirty: choice === 'discard',
              strict: true,
            });
          } catch (err) {
            setUpdateError(
              `保存打开标签会话失败，已中止更新：${err instanceof Error ? err.message : String(err)}`,
            );
            return;
          }
          if (
            !flushRes.ok ||
            (choice !== 'discard' && store.getState().anyDirty && !flushRes.allDirtyPersisted)
          ) {
            setUpdateError(
              choice === 'discard'
                ? '未能清理本地会话草稿（可能存在另一运行实例或会话只读），已中止更新'
                : '未能完整保存打开标签会话，已中止更新；请先手动保存文档',
            );
            return;
          }
        }

        setUpdateProgress({ phase: 'downloading', downloadedBytes: 0, totalBytes: null });
        await desktopApi.installAppUpdate(targetVersion);
      } catch (err) {
        setUpdateError(err instanceof Error ? err.message : String(err));
      } finally {
        updateInstallingRef.current = false;
        setUpdateInstalling(false);
        setUpdateProgress(null);
      }
    },
    [editorRef, flushSessionNow, licenseLockedRef, saveAllDirtyTabs, store],
  );

  useEffect(() => {
    if ((!sessionRestored && !licenseLocked) || autoUpdateCheckedRef.current) return;
    const timer = window.setTimeout(() => {
      if (autoUpdateCheckedRef.current) return;
      autoUpdateCheckedRef.current = true;
      void runUpdateCheck(false);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [licenseLocked, runUpdateCheck, sessionRestored]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void desktopApi
      .onUpdateProgress((payload) => {
        if (!disposed) {
          setUpdateProgress(payload);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const openUpdateModal = useCallback(() => {
    setUpdateError(null);
    setUpdateModalOpen(true);
  }, []);

  const closeUpdateModal = useCallback(() => {
    if (!updateInstallingRef.current) {
      setUpdateModalOpen(false);
    }
  }, []);

  return {
    updateInfo,
    updateModalOpen,
    setUpdateModalOpen,
    updateModalOpenRef,
    updateInstalling,
    updateInstallingRef,
    updateProgress,
    updateError,
    runUpdateCheck,
    handleInstallUpdate,
    openUpdateModal,
    closeUpdateModal,
  };
}
