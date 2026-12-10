import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiMode } from './api.js';
import type { DataMode } from '../types/index.js';

export interface ModeDataState<T> {
  data: T | null;
  loadedMode: DataMode | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  hasDataForMode: boolean;
  reload: () => Promise<void>;
}

export interface UseModeDataOptions {
  dataMode: DataMode;
  refreshTick: number;
  extraDeps?: ReadonlyArray<unknown>;
}

/**
 * Loads mode-scoped telemetry cleanly:
 * - On initial load or LIVE <-> DEMO switch, clears previous-mode records immediately and enters `loading`.
 * - On same-mode refreshes, preserves valid records (`refreshing: true`) and never flashes empty states.
 * - Drops stale in-flight responses if the mode changed or a newer request completed first.
 * - Exposes explicit `error` + `reload()` so pages distinguish loading, error/retry, and confirmed empty.
 */
export function useModeData<T>(
  dataMode: DataMode,
  refreshTick: number,
  fetcher: (mode: DataMode) => Promise<T>,
  extraDeps?: ReadonlyArray<unknown>
): ModeDataState<T>;
export function useModeData<T>(
  fetcher: (mode: DataMode) => Promise<T>,
  options: UseModeDataOptions
): ModeDataState<T>;
export function useModeData<T>(
  arg1: DataMode | ((mode: DataMode) => Promise<T>),
  arg2: number | UseModeDataOptions,
  arg3?: (mode: DataMode) => Promise<T>,
  arg4: ReadonlyArray<unknown> = []
): ModeDataState<T> {
  const isOptionsCall = typeof arg1 === 'function';
  const dataMode: DataMode = isOptionsCall ? (arg2 as UseModeDataOptions).dataMode : arg1;
  const refreshTick: number = isOptionsCall ? (arg2 as UseModeDataOptions).refreshTick : (arg2 as number);
  const fetcher: (mode: DataMode) => Promise<T> = isOptionsCall ? arg1 : (arg3 as (mode: DataMode) => Promise<T>);
  const extraDeps: ReadonlyArray<unknown> = isOptionsCall ? (arg2 as UseModeDataOptions).extraDeps ?? [] : arg4;

  const [state, setState] = useState<{
    data: T | null;
    loadedMode: DataMode | null;
    loading: boolean;
    refreshing: boolean;
    error: string | null;
  }>({
    data: null,
    loadedMode: null,
    loading: true,
    refreshing: false,
    error: null,
  });

  const seqRef = useRef(0);
  const inFlight = useRef<{ seq: number; mode: DataMode; signature: string; refreshQueued: boolean } | null>(null);

  useEffect(() => () => {
    seqRef.current += 1;
    inFlight.current = null;
  }, []);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const execute = useCallback(
    async (modeAtCall: DataMode, isModeChange: boolean, signature: string, background = false): Promise<void> => {
      const pending = inFlight.current;
      if (background && pending?.mode === modeAtCall && pending.signature === signature) {
        pending.refreshQueued = true;
        return;
      }
      const seq = ++seqRef.current;
      inFlight.current = { seq, mode: modeAtCall, signature, refreshQueued: false };
      setState((prev) => {
        const sameModeWithData = !isModeChange && prev.loadedMode === modeAtCall && prev.data !== null;
        if (sameModeWithData) {
          return { ...prev, refreshing: true, error: null };
        }
        return {
          data: null,
          loadedMode: null,
          loading: true,
          refreshing: false,
          error: null,
        };
      });

      try {
        const result = await fetcherRef.current(modeAtCall);
        if (seq !== seqRef.current || getApiMode() !== modeAtCall) {
          return;
        }
        setState({
          data: result,
          loadedMode: modeAtCall,
          loading: false,
          refreshing: false,
          error: null,
        });
      } catch (err) {
        if (seq !== seqRef.current || getApiMode() !== modeAtCall) {
          return;
        }
        const message = err instanceof Error ? err.message : 'Unable to load telemetry data.';
        setState((prev) => ({
          data: prev.loadedMode === modeAtCall ? prev.data : null,
          loadedMode: prev.loadedMode === modeAtCall ? prev.loadedMode : null,
          loading: false,
          refreshing: false,
          error: message,
        }));
      } finally {
        const current = inFlight.current;
        if (current?.seq === seq) {
          inFlight.current = null;
          if (current.refreshQueued && getApiMode() === modeAtCall) {
            void execute(modeAtCall, false, signature, true);
          }
        }
      }
    },
    []
  );

  const prevModeRef = useRef<DataMode | null>(null);
  const depsSignature = JSON.stringify(extraDeps);

  useEffect(() => {
    const modeChanged = prevModeRef.current !== null && prevModeRef.current !== dataMode;
    prevModeRef.current = dataMode;
    void execute(dataMode, modeChanged, depsSignature, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataMode, refreshTick, depsSignature, execute]);

  const reload = useCallback(async () => {
    await execute(dataMode, false, depsSignature);
  }, [dataMode, depsSignature, execute]);

  const hasDataForMode = state.loadedMode === dataMode && state.data !== null;

  return {
    data: hasDataForMode ? state.data : null,
    loadedMode: state.loadedMode,
    loading: state.loading || (state.loadedMode !== dataMode && state.error === null),
    refreshing: state.refreshing,
    error: state.error,
    hasDataForMode,
    reload,
  };
}
