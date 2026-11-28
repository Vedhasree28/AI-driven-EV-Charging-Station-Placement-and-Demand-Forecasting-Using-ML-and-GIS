import { useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  applyXGBoostForecast,
  buildXGBoostInput,
  derive,
  mergeLiveStations,
  STATIONS,
  type DerivedBundle,
} from "@/lib/ev-data";
import { getLiveSnapshot, type LiveSnapshot } from "@/lib/live.functions";
import { runXGBoostForecast, type XGBoostInput } from "@/lib/xgboost.functions";
import { LIVE_CONFIG } from "@/lib/config";

export const LIVE_REFRESH_MS = LIVE_CONFIG.refreshMs;

/**
 * Historical CSV/JSON baseline overlaid with a live snapshot, then passed
 * through a real XGBoost regressor for demand predictions and diagnostics.
 */
export function useEVData() {
  const baseline = useMemo<DerivedBundle>(() => derive(STATIONS), []);

  const cities = useMemo(
    () =>
      baseline.areaDemand
        .slice(0, 12)
        .map((a) => {
          const point = baseline.demandPoints.find((p) => p.area === a.area);
          return { name: a.area, lat: point?.lat ?? 0, lng: point?.lng ?? 0 };
        })
        .filter((c) => c.lat !== 0),
    [baseline],
  );

  const fetchLive = useServerFn(getLiveSnapshot);
  const fetchXGBoost = useServerFn(runXGBoostForecast);

  const liveQuery = useQuery<LiveSnapshot>({
    queryKey: ["ev-live-snapshot", cities.map((c) => c.name).join(",")],
    queryFn: () => fetchLive({ data: { cities } }),
    enabled: cities.length > 0,
    refetchInterval: LIVE_REFRESH_MS,
    refetchOnWindowFocus: true,
    staleTime: LIVE_REFRESH_MS,
    retry: 1,
  });

  const live = liveQuery.data ?? null;
  const stations = useMemo(
    () => (live ? mergeLiveStations(STATIONS, live) : STATIONS),
    [live],
  );
  const xgboostInput = useMemo<XGBoostInput>(() => {
    // Fit on the historical station/EV baseline (with current weather so the
    // weather feature has real variance), then predict on the live-merged
    // supply snapshot. Scoring the same rows used for fitting would make every
    // prediction in-sample and hide the effect of live station supply.
    const historical = buildXGBoostInput(STATIONS, live);
    const current = buildXGBoostInput(stations, live);
    return {
      featureNames: current.featureNames,
      train: historical.train,
      predict: current.predict,
    };
  }, [stations, live]);

  const modelQuery = useQuery({
    queryKey: [
      "ev-xgboost-forecast",
      live?.fetchedAt ?? "baseline",
      stations.length,
      xgboostInput.train.length,
    ],
    queryFn: () => fetchXGBoost({ data: xgboostInput }),
    enabled: xgboostInput.train.length > 0 && xgboostInput.predict.length > 0,
    // Keep the last trained model visible while a new snapshot is retraining.
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    staleTime: LIVE_REFRESH_MS,
    retry: 1,
  });

  const data = useMemo<DerivedBundle>(() => {
    const derived = live ? derive(stations, live) : baseline;
    const withModel = modelQuery.data
      ? applyXGBoostForecast(derived, xgboostInput, modelQuery.data)
      : derived;
    // Do not flash a failure-sounding label while the first model is fitting.
    if (!modelQuery.data && !modelQuery.error && modelQuery.isFetching) {
      return {
        ...withModel,
        modelMetrics: {
          ...withModel.modelMetrics,
          modelName: "Training XGBoost model…",
        },
      };
    }
    return withModel;
  }, [
    baseline,
    live,
    modelQuery.data,
    modelQuery.error,
    modelQuery.isFetching,
    stations,
    xgboostInput,
  ]);

  const modelError = (modelQuery.error as Error | null) ?? null;
  const liveError = (liveQuery.error as Error | null) ?? null;

  return {
    data,
    isLoading: modelQuery.isLoading && !modelQuery.data,
    // A failed live refresh still renders the baseline; a model failure is the
    // only hard error for data consumers.
    error: modelError ?? (live ? null : liveError),

    // Live feed problems (server fn failure, missing/invalid OpenChargeMap key).
    // The map and model still render from the baseline dataset when this is set.
    liveError,
    // User-facing explanation for a baseline-only station feed, including
    // an outright server-fn failure when no snapshot was returned.
    liveMessage:
      live?.stationFeedMessage ?? (liveQuery.error as Error | null)?.message ?? null,
    isLive: Boolean(live),
    isRefreshing: liveQuery.isFetching || modelQuery.isFetching,
    lastUpdated: live?.fetchedAt ?? modelQuery.data?.trainedAt ?? null,
    refresh: () => {
      void liveQuery.refetch();
      void modelQuery.refetch();
    },
  };
}
