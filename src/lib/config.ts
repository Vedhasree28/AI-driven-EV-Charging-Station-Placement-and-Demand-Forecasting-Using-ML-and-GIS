// Shared configuration. These are settings, not dataset values — they stay
// constant while the live data layer updates underneath them.

export const APP_NAME = "VoltGrid AI";
export const THEME_STORAGE_KEY = "voltgrid-theme";

export const LIVE_CONFIG = {
  refreshMs: 5 * 60 * 1000,
  weatherUrl: "https://api.open-meteo.com/v1/forecast",
  weatherTimezone: "Asia/Kolkata",
  weatherTimeoutMs: 8_000,
  ocmUrl: "https://api.openchargemap.io/v3/poi/",
  ocmParams: {
    output: "json",
    countrycode: "IN",
    maxresults: 2000,
    compact: true,
    verbose: false,
    opendata: true,
  },
  ocmTimeoutMs: 15_000,
  maxCities: 20,
  maxCityNameLength: 80,
} as const;

export const MAP_CONFIG = {
  center: [22.9734, 78.6569] as [number, number],
  initialZoom: 5,
  flyToZoom: 13,
  flyToDuration: 0.8,
  tileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  maxZoom: 19,
  coverageRadiusKm: 5,
  coverageRadiusM: 5_000,
  userCircleRadiusM: 400,
  geolocationTimeoutMs: 5_000,
  heatmap: {
    baseRadius: 14,
    radiusPerIntensity: 26,
    baseOpacity: 0.18,
    opacityPerIntensity: 0.25,
    highThreshold: 0.75,
    mediumThreshold: 0.4,
  },
  recommendationRadius: 9,
} as const;

export const MAP_COLORS = {
  online: "#5EE6A3",
  offline: "#F26D6D",
  unknown: "#FFC857",
  coverage: "#78E9E1",
  recommendation: "#C6F04A",
  user: "#38bdf8",
} as const;

export const GEO_CONFIG = {
  earthRadiusKm: 6371,
  etaSpeedKph: 30,
  minEtaMinutes: 2,
} as const;

export const ML_CONFIG = {
  xgboostVersion: "3.4.1",
  modelName: "XGBoost Regressor v3.4.1 (WASM)",
  numRound: 80,
  maxDepth: 4,
  eta: 0.12,
  lambda: 1,
  subsample: 0.9,
  colsampleByTree: 0.9,
  validationRatio: 0.2,
  minTrainingRows: 8,
} as const;

// Forecast calibration settings — assumptions, not dataset values. Keeping them
// here makes every derived series tunable from one place.
export const FORECAST_CONFIG = {
  // Effective full-load hours per day (CUF ~16%) converting installed kW to kWh/day.
  energyHoursPerDay: 3.8,
  // Coincident peak load as a fraction of installed capacity.
  peakLoadFactor: 0.74,
  // Share of daily energy by hour (00:00–23:00); normalised before use.
  hourlyProfile: [
    0.22, 0.18, 0.15, 0.14, 0.18, 0.28,
    0.52, 0.78, 0.94, 0.88, 0.76, 0.72,
    0.70, 0.68, 0.72, 0.81, 0.91, 1.00,
    0.96, 0.89, 0.75, 0.58, 0.42, 0.30,
  ],
  // Weekday multipliers indexed by Date.getDay(): Sun, Mon, Tue, Wed, Thu, Fri, Sat.
  weekdayWeights: [0.94, 1.02, 1.04, 1.03, 1.05, 1.07, 0.98],
  // Monthly seasonality indexed 0–11 (Jan–Dec).
  monthWeights: [0.95, 0.97, 1.02, 1.08, 1.14, 1.12, 0.96, 0.98, 1.02, 1.09, 1.12, 1.08],
  // Fraction of the daily peak that defines the reported peak window.
  peakWindowTolerance: 0.9,
  // Floor for a single city's modelled daily energy.
  minCityDailyKwh: 500,
  // Utilisation assumption used when sizing a recommended hub.
  recommendedHubHoursPerDay: 4.2,
  // Fleet charging behaviour used to estimate unmet daily energy.
  evDailyKm: 38,
  evKwhPerKm: 0.16,
  // Average energy delivered per charging session.
  avgSessionKwh: 34,
} as const;

export const EXTERNAL_URLS = {
  gmapsDirections: "https://www.google.com/maps/dir/",
  gmapsSearch: "https://www.google.com/maps/search/",
} as const;
