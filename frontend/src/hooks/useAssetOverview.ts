'use client';

/**
 * Data for the overview screens (/sld, /command-area-map): the caller's 4G controllers and open
 * alarms (Redux controller slice, kept live by ControllerLiveBridge), the Project → Plant → Site
 * tree and scope (hierarchy slice, shared with the Dashboard), and the caller's Groundwater sites
 * (useGroundOverview). Each source loads only when the user has its module; the backend enforces
 * page, module and per-customer site ownership on every request and socket join.
 */
import { useCallback, useEffect, useMemo } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllerAlarms, fetchControllers } from '@/store/slices/controllerSlice';
import { useRole } from '@/hooks/useRole';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import { useGroundOverview } from '@/hooks/useGroundOverview';
import { controllerInScope, controllerViews, groundInScope, groundViews } from '@/lib/assetOverview';

export function useAssetOverview() {
  const dispatch = useDispatch<AppDispatch>();
  const { canAccessModule } = useRole();
  const canControllers = canAccessModule('scada.controllers');
  const canGround = canAccessModule('scada.ground_monitoring');
  const controllers = useSelector((s: RootState) => s.controllers);
  const { tree, scope } = useSelector((s: RootState) => s.hierarchy);
  const ground = useGroundOverview(canGround);
  const nowMono = useMonotonicNow(1000);

  useEffect(() => {
    if (!canControllers) return;
    dispatch(fetchControllers());
    dispatch(fetchControllerAlarms());
  }, [canControllers, dispatch]);

  const allControllers = useMemo(
    () => (canControllers ? controllerViews(controllers.entries, controllers.alarms.items, controllers.thresholds, nowMono) : []),
    [canControllers, controllers.entries, controllers.alarms.items, controllers.thresholds, nowMono],
  );
  // Wall clock for ground freshness (server timestamps), advanced with the same 1 s tick.
  const nowMs = typeof performance !== 'undefined' ? Math.round(performance.timeOrigin + nowMono) : 0;
  const allGround = useMemo(
    () => (canGround && ground.sites ? groundViews(ground.sites, ground.live, nowMs) : []),
    [canGround, ground.sites, ground.live, nowMs],
  );

  const scopedControllers = useMemo(() => allControllers.filter((c) => controllerInScope(c, scope)), [allControllers, scope]);
  const scopedGround = useMemo(() => allGround.filter((g) => groundInScope(g, scope)), [allGround, scope]);

  const lastUpdate = useMemo(() => {
    const times = [
      controllers.lastLoadedAt ? Date.parse(controllers.lastLoadedAt) : NaN,
      ...scopedControllers.map((c) => (c.lastTelemetryAt ? Date.parse(c.lastTelemetryAt) : NaN)),
      ...scopedGround.map((g) => (g.telemetryAt ? Date.parse(g.telemetryAt) : NaN)),
      ground.lastEventAt ?? NaN,
    ].filter((t) => Number.isFinite(t));
    return times.length ? new Date(Math.max(...times)).toISOString() : null;
  }, [controllers.lastLoadedAt, scopedControllers, scopedGround, ground.lastEventAt]);

  const loading = (canControllers && !controllers.loaded && controllers.loading) || (canGround && ground.sites === null && ground.loading);
  const errors = [
    canControllers && controllers.error ? `4G controllers: ${controllers.error.message}` : null,
    canControllers && controllers.alarms.error ? `Alarms: ${controllers.alarms.error.message}` : null,
    canGround && ground.error ? `Groundwater sites: ${ground.error}` : null,
  ].filter((e): e is string => !!e);

  // Stable across renders: callers (the Command Center's loadAll) list it as an effect dependency.
  const { reload: reloadGround } = ground;
  const retry = useCallback(() => {
    if (canControllers) { dispatch(fetchControllers()); dispatch(fetchControllerAlarms()); }
    if (canGround) reloadGround();
  }, [canControllers, canGround, dispatch, reloadGround]);

  return {
    canControllers, canGround, tree, scope,
    controllers: scopedControllers, grounds: scopedGround,
    loading, errors, retry, lastUpdate,
    groundLinked: ground.connected,
    groundBroker: ground.broker,
    groundTruncated: ground.truncated,
    /** Unscoped controller list loaded (the scope filter may still leave none). */
    controllersLoaded: controllers.loaded,
    groundLoaded: ground.sites !== null,
    controllerError: canControllers && controllers.error ? controllers.error.message : null,
    groundError: canGround ? ground.error : null,
    alarms: controllers.alarms,
    brokerConnected: controllers.brokerConnected,
    entryCount: controllers.entries.length,
  };
}
