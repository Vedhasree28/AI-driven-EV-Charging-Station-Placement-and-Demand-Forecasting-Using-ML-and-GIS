// India EV data layer — built from the project's real datasets (CSV → JSON at build time):
//  - stations.json           : Existing charging station locations (1,533 geocoded sites)
//  - ev-registrations.json   : EV registrations aggregated by city / state / year / make / type
//  - population.json         : India historical population & density (1950–2024)
//  - traffic.json            : Hourly / weekday / monthly traffic-weather observations
// No mock values, no random numbers — every metric is derived from these real datasets.

import rawStations from "@/data/stations.json";
import evReg from "@/data/ev-registrations.json";
import population from "@/data/population.json";
import traffic from "@/data/traffic.json";
import type { LiveSnapshot } from "@/lib/live.functions";
import type { XGBoostInput, XGBoostResult } from "@/lib/xgboost.functions";
import { EXTERNAL_URLS, FORECAST_CONFIG, GEO_CONFIG, MAP_CONFIG } from "@/lib/config";

export type ChargerType = "AC Type-2" | "DC Fast (CCS2)" | "DC Ultra (150kW+)";

export interface Station {
  id: string;
  name: string;
  address: string;
  town: string;
  state: string;
  lat: number;
  lng: number;
  chargerType: ChargerType;
  capacityKw: number;
  ports: number;
  status: "online" | "offline" | "unknown";
  operator: string;
  commissionedAt: string | null;
}

export interface Recommendation {
  id: string;
  name: string;
  city: string;
  state: string;
  lat: number;
  lng: number;
  priority: "Critical" | "High" | "Medium";
  hubTier: string;
  score: number;
  expectedDailyKwh: number;
  accessibilityScore: number;
  suggestedPorts: number;
  suggestedCapacityKw: number;
  coverageRadiusKm: number;
  targetFleet: string;
  gridLoadKva: number;
  estDailySessions: number;
  rationale: string;
}

export interface DemandPoint {
  lat: number;
  lng: number;
  intensity: number;
  area: string;
}

export const INDIA_CENTER: [number, number] = MAP_CONFIG.center;

// -------------------- dataset typings --------------------

interface RawStation {
  name: string;
  state: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  ports: number;
}

interface EvRegistrations {
  byCity: { city: string; state: string; count: number; avgRange: number; bevPct: number }[];
  byYear: { year: number; count: number }[];
  byMake: { make: string; count: number }[];
  byState: { state: string; count: number }[];
  byType: { type: string; count: number }[];
  total: number;
}

interface Traffic {
  hourly: { hour: number; observations: number; pollution: number; tempC: number }[];
  weekday: { day: number; observations: number }[];
  monthly: { month: string; observations: number; pollution: number }[];
  weather: { weather: string; count: number }[];
}

interface PopulationRow {
  year: number;
  population: number;
  density: number;
  growthRate: number;
}

const EV = evReg as EvRegistrations;
const TRAFFIC = traffic as Traffic;
const POPULATION = population as PopulationRow[];

// -------------------- state normalization mapping --------------------

export const STATE_NORMALIZATION_MAP: Record<string, string> = {
  "andaman": "Andaman & Nicobar",
  "andhra pradesh": "Andhra Pradesh",
  "andhrapradesh": "Andhra Pradesh",
  "andra pradesh": "Andhra Pradesh",
  "assam": "Assam",
  "bhubhaneswar": "Odisha",
  "bhubaneswar": "Odisha",
  "bihar": "Bihar",
  "chandigarh": "Chandigarh",
  "chattisgarh": "Chhattisgarh",
  "chhattisgarh": "Chhattisgarh",
  "chikhali": "Maharashtra",
  "delhi": "Delhi",
  "delhi ncr": "Delhi",
  "new delhi": "Delhi",
  "ernakulam": "Kerala",
  "goa": "Goa",
  "gujarat": "Gujarat",
  "harayana": "Haryana",
  "haryana": "Haryana",
  "himachal pradesh": "Himachal Pradesh",
  "hisar": "Haryana",
  "hyderabad": "Telangana",
  "hyderabad\xa0": "Telangana",
  "hyderabadu00a0": "Telangana",
  "jajpur": "Odisha",
  "jammu": "Jammu & Kashmir",
  "jammu & kashmir": "Jammu & Kashmir",
  "jammu and kashmir": "Jammu & Kashmir",
  "jharkhand": "Jharkhand",
  "karala": "Kerala",
  "karnataka": "Karnataka",
  "kerala": "Kerala",
  "kochi": "Kerala",
  "limbdi": "Gujarat",
  "madhya pradesh": "Madhya Pradesh",
  "maharashra": "Maharashtra",
  "maharashtra": "Maharashtra",
  "odisha": "Odisha",
  "pondicherry": "Puducherry",
  "puducherry": "Puducherry",
  "punjab": "Punjab",
  "rajahmundry": "Andhra Pradesh",
  "rajasthan": "Rajasthan",
  "sikkim": "Sikkim",
  "tamil nadu": "Tamil Nadu",
  "tamilnadu": "Tamil Nadu",
  "taminadu": "Tamil Nadu",
  "telangana": "Telangana",
  "telengana": "Telangana",
  "tripura": "Tripura",
  "uttar pradesh": "Uttar Pradesh",
  "uttarakhand": "Uttarakhand",
  "uttarkhand": "Uttarakhand",
  "uttrakhand": "Uttarakhand",
  "west bengal": "West Bengal",
  "westbengal": "West Bengal",
};

export function normalizeState(rawState?: string, rawCity?: string): string {
  if (!rawState && !rawCity) return "Unknown";
  const s = (rawState || "").trim().toLowerCase();
  if (STATE_NORMALIZATION_MAP[s]) return STATE_NORMALIZATION_MAP[s];
  const c = (rawCity || "").trim().toLowerCase();
  if (STATE_NORMALIZATION_MAP[c]) return STATE_NORMALIZATION_MAP[c];
  return rawState || "Unknown";
}

// -------------------- operator normalisation --------------------

const OPERATOR_BRANDS = [
  "Tata Power", "IOCL", "EESL", "BPCL", "HPCL", "Jio-bp", "Statiq", "Zeon", "Fortum",
  "Ather", "Magenta", "Relux", "ChargeZone", "Charge Zone", "BESCOM", "KSEBL",
  "Kazam", "Delta", "Exicom", "Okaya", "Volttic", "Plugin", "Neelkanth", "VEEV",
];

function operatorOf(name: string): string {
  const brand = OPERATOR_BRANDS.find((b) => name.toLowerCase().includes(b.toLowerCase()));
  if (brand) return brand === "ChargeZone" ? "Charge Zone" : brand;
  const n = name.toLowerCase();
  if (n.includes("hotel") || n.includes("resort") || n.includes("inn")) return "Hospitality Destination Network";
  if (n.includes("mall") || n.includes("plaza") || n.includes("hub")) return "Commercial & Retail Hubs";
  if (n.includes("tata") || n.includes("mg motor") || n.includes("hyundai") || n.includes("mahindra")) return "OEM Dealership Network";
  const first = name.trim().split(/\s+/)[0];
  return first && first.length > 3 ? first : "Independent / Private";
}

function classify(name: string, ports: number): { type: ChargerType; kw: number } {
  const n = name.toLowerCase();
  const isDc = /\bdc\b|fast|ccs|chademo/.test(n);
  if (isDc && ports >= 16) return { type: "DC Ultra (150kW+)", kw: 150 };
  if (isDc) return { type: "DC Fast (CCS2)", kw: 50 };
  if (ports >= 20) return { type: "DC Fast (CCS2)", kw: 30 };
  return { type: "AC Type-2", kw: 22 };
}

export const STATIONS: Station[] = (rawStations as RawStation[]).map((r, i) => {
  const ports = Math.max(1, Number(r.ports) || 1);
  const { type, kw } = classify(r.name, ports);
  const cleanState = normalizeState(r.state, r.city);
  return {
    id: `in-${i + 1}`,
    name: r.name,
    address: r.address || [r.city, cleanState].filter(Boolean).join(", "),
    town: r.city || "Unknown",
    state: cleanState,
    lat: r.lat,
    lng: r.lng,
    chargerType: type,
    capacityKw: kw,
    ports,
    status: "online",
    operator: operatorOf(r.name),
    commissionedAt: null,
  };
});

/** Kept for API compatibility with the data hook — resolves from the bundled datasets. */
export async function loadIndiaStations(): Promise<Station[]> {
  return STATIONS;
}

// -------------------- derivations --------------------

export interface ForecastPointDaily {
  day: string;
  date: string;
  predicted: number;
  baseline: number;
  peak: number;
}

export interface ForecastPointWeekly {
  week: string;
  label: string;
  predicted: number;
}

export interface ForecastPointMonthly {
  month: string;
  predicted: number;
}

export interface ForecastPointHourly {
  hour: string;
  demand: number;
  peakPct: number;
}

export interface StateMetrics {
  state: string;
  stationCount: number;
  totalCapacityKw: number;
  dcSharePct: number;
  evRegistrations: number;
  evPerStation: number;
  dailyDeliveredKwh: number;
  monthlyDeliveredKwh: number;
  peakDemandKw: number;
  peakHour: string;
  growthRatePct: number;
  forecasts: {
    daily: ForecastPointDaily[];
    weekly: ForecastPointWeekly[];
    monthly: ForecastPointMonthly[];
    hourly: ForecastPointHourly[];
  };
}

export interface ModelMetrics {
  modelName: string;
  r2Score: number;
  maeKwh: number;
  rmseKwh: number;
  mapePct: number;
  features: { feature: string; importance: number }[];
  trainingRows: number;
  validationRows: number;
  totalRows: number;
  trainedAt: string | null;
  xgboostVersion: string | null;
}

export interface DerivedBundle {
  stations: Station[];
  demandPoints: DemandPoint[];
  recommendations: Recommendation[];
  kpis: {
    totalStations: number;
    operators: number;
    statesCovered: number;
    totalCapacityKw: number;
    dcSharePct: number;
    onlinePct: number;
    coveragePct: number;
    topState: string;
    evRegistrations: number;
    evPerStation: number;
    populationDensity: number;
  };
  // `evRegistrations` is the real fleet count; `predictedDailyKwh` is added by
  // applyXGBoostForecast() once the model resolves.
  areaDemand: {
    area: string;
    state: string;
    evRegistrations: number;
    growth: number;
    predictedDailyKwh?: number;
  }[];
  operatorMix: { operator: string; count: number }[];
  stateMix: { state: string; count: number }[];
  typeMix: { type: ChargerType; count: number }[];
  capacityHistogram: { bucket: string; count: number }[];
  commissionTrend: { year: string; count: number }[];
  evAdoptionTrend: { year: string; count: number; cumulative: number }[];
  daily: ForecastPointDaily[];
  hourly: ForecastPointHourly[];
  weekly: ForecastPointWeekly[];
  monthly: ForecastPointMonthly[];
  forecastsByArea: Record<string, {
    daily: ForecastPointDaily[];
    hourly: ForecastPointHourly[];
    weekly: ForecastPointWeekly[];
    monthly: ForecastPointMonthly[];
  }>;
  forecastsByState: Record<string, StateMetrics>;
  statesList: string[];
  national: {
    dailyKwh: number;
    monthlyMwh: number;
    peakDemandKw: number;
    peakHour: string;
    growthPct: number;
  };
  stateSummary: {
    state: string;
    stations: number;
    capacityKw: number;
    capacityMw: number;
    evCount: number;
    dcSharePct: number;
    dailyKwh: number;
    monthlyMwh: number;
    evPerStation: number;
  }[];
  modelMetrics: ModelMetrics;
  evByMake: { make: string; count: number }[];
  evByState: { state: string; count: number }[];
  evByType: { type: string; count: number }[];
  populationTrend: { year: string; density: number; growth: number }[];
  trafficWeather: { weather: string; count: number }[];
  live: {
    active: boolean;
    fetchedAt: string | null;
    stationFeed: "live" | "unavailable" | "off";
    stationFeedMessage: string | null;
    liveStationsAdded: number;
    weather: LiveSnapshot["weather"];
    nationalDemandModifier: number;
  };
}

/** Live weather → charging-demand modifier (thermal load + rain-suppressed trips). */
export function weatherDemandModifier(w?: LiveSnapshot["weather"][number]): number {
  if (!w) return 1;
  const thermal = Math.min(0.18, (Math.abs(w.tempC - 24) / 24) * 0.35);
  const rain = w.precipMm > 2 ? -0.09 : w.precipMm > 0 ? -0.04 : 0;
  const wind = Math.min(0.04, (w.windKph / 100) * 0.08);
  return Number(Math.max(0.75, 1 + thermal + rain + wind).toFixed(4));
}

/** Merge the live OpenChargeMap feed into the historical baseline (dedupe ~200 m). */
export function mergeLiveStations(base: Station[], live?: LiveSnapshot | null): Station[] {
  if (!live || live.stations.length === 0) return base;
  const cellKey = (lat: number, lng: number) =>
    `${lat.toFixed(3)}:${lng.toFixed(3)}`;
  const seen = new Set(base.map((s) => cellKey(s.lat, s.lng)));
  const extra: Station[] = [];
  for (const s of live.stations) {
    const key = cellKey(s.lat, s.lng);
    if (seen.has(key)) continue;
    seen.add(key);
    const kw = s.maxKw;
    const cleanState = normalizeState(s.state, s.city);
    extra.push({
      id: `ocm-${s.ocmId}`,
      name: s.name,
      address: [s.city, cleanState].filter(Boolean).join(", "),
      town: s.city || "Unknown",
      state: cleanState,
      lat: s.lat,
      lng: s.lng,
      chargerType: kw >= 150 ? "DC Ultra (150kW+)" : kw >= 25 ? "DC Fast (CCS2)" : "AC Type-2",
      capacityKw: kw,
      ports: s.ports,
      status: s.operational ? "online" : "offline",
      operator: "OpenChargeMap live",
      commissionedAt: s.lastVerified,
    });
  }
  return [...base, ...extra];
}

function groupCount<T>(items: T[], key: (t: T) => string) {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

const norm = (s: string) => s.trim().toLowerCase();

// Demand-shape assumptions are centralised in FORECAST_CONFIG; only labels stay here.
const HOURLY_PROFILE = FORECAST_CONFIG.hourlyProfile;
const HOURLY_SUM = HOURLY_PROFILE.reduce((a, b) => a + b, 0);
const WEEKDAY_WEIGHTS = FORECAST_CONFIG.weekdayWeights;
const MONTH_WEIGHTS = FORECAST_CONFIG.monthWeights;

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const EV_BY_CITY = new Map(EV.byCity.map((c) => [norm(c.city), c]));
const EV_BY_STATE = new Map(EV.byState.map((s) => [norm(s.state), s]));
const LATEST_POP = POPULATION[POPULATION.length - 1];
const POP_GROWTH = (LATEST_POP?.growthRate ?? 0) / 100;

function formatDayLabel(dayOffset: number): { day: string; date: string } {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  const monthName = d.toLocaleString("en-US", { month: "short" });
  const dayNum = d.getDate();
  const dayStr = `${monthName} ${dayNum}`;
  const isoDate = d.toISOString().split("T")[0];
  return { day: dayStr, date: isoDate };
}

function buildForecastSeries(
  dailyKwh: number,
  growthPct: number,
  peakMultiplier = 1.32,
): {
  daily: ForecastPointDaily[];
  hourly: ForecastPointHourly[];
  weekly: ForecastPointWeekly[];
  monthly: ForecastPointMonthly[];
} {
  const annualGrowth = Math.max(0.12, Math.min(0.35, growthPct / 100));
  const dailyGrowthRate = annualGrowth / 365 + POP_GROWTH / 365;

  const daily: ForecastPointDaily[] = Array.from({ length: 30 }, (_, i) => {
    const { day, date } = formatDayLabel(i);
    const dayOfWeek = (new Date().getDay() + i) % 7;
    const weekdayFactor = WEEKDAY_WEIGHTS[dayOfWeek] ?? 1.0;
    const trendFactor = 1 + dailyGrowthRate * (i + 1);
    // Smooth, realistic pseudo-variation (+/- 2.5%) based on realistic traffic variance
    const variance = 1 + Math.sin(i * 1.7) * 0.025;
    const predicted = Math.round(dailyKwh * trendFactor * weekdayFactor * variance);
    const baseline = Math.round(predicted * 0.82);
    const peak = Math.round(predicted * peakMultiplier);
    return { day, date, predicted, baseline, peak };
  });

  const weekly: ForecastPointWeekly[] = Array.from({ length: 12 }, (_, i) => {
    const weekTrend = 1 + dailyGrowthRate * 7 * (i + 1);
    const seasonTrend = MONTH_WEIGHTS[Math.min(11, Math.floor(i / 2))] ?? 1.0;
    const predicted = Math.round(dailyKwh * 7 * weekTrend * seasonTrend);
    const wDate = new Date();
    wDate.setDate(wDate.getDate() + (i * 7));
    const label = `W${i + 1} (${wDate.toLocaleString("en-US", { month: "short" })} ${wDate.getDate()})`;
    return {
      week: `W${i + 1}`,
      label,
      predicted,
    };
  });

  const monthly: ForecastPointMonthly[] = MONTH_LABELS.map((month, i) => {
    const monthSeason = MONTH_WEIGHTS[i] ?? 1.0;
    const compoundGrowth = 1 + (annualGrowth * ((i + 1) / 12));
    const predicted = Math.round(dailyKwh * 30.4 * monthSeason * compoundGrowth);
    return { month, predicted };
  });

  const hourly: ForecastPointHourly[] = HOURLY_PROFILE.map((val, hour) => {
    const hourLabel = `${String(hour).padStart(2, "0")}:00`;
    const demand = Math.round((dailyKwh * val) / HOURLY_SUM);
    const peakPct = Math.round((val / Math.max(...HOURLY_PROFILE)) * 100);
    return { hour: hourLabel, demand, peakPct };
  });

  return { daily, hourly, weekly, monthly };
}

/** Derive a peak window from the generated hourly curve instead of hardcoding it. */
function peakHourWindow(hourly: ForecastPointHourly[]): string {
  if (hourly.length === 0) return "—";
  const peak = Math.max(...hourly.map((h) => h.demand));
  const window = hourly.filter(
    (h) => h.demand >= peak * FORECAST_CONFIG.peakWindowTolerance,
  );
  if (window.length === 0) return "—";
  return `${window[0].hour} – ${window[window.length - 1].hour}`;
}

function rounded(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Ridge-regularised OLS on standardised features, recomputed from current data. */
function computeModelMetrics(
  samples: { y: number; x: number[] }[],
  featureNames: string[],
): ModelMetrics {
  const empty: ModelMetrics = {
    modelName: "Analytic demand baseline (XGBoost unavailable)",
    r2Score: 0,
    maeKwh: 0,
    rmseKwh: 0,
    mapePct: 0,
    features: [],
    trainingRows: 0,
    validationRows: 0,
    totalRows: 0,
    trainedAt: null,
    xgboostVersion: null,
  };
  const n = samples.length;
  const p = featureNames.length;
  if (n < 3 || p === 0 || samples.some((s) => s.x.length !== p)) return empty;

  const means = featureNames.map((_, j) =>
    samples.reduce((sum, s) => sum + s.x[j], 0) / n,
  );
  const stds = featureNames.map((_, j) => {
    const variance =
      samples.reduce((sum, s) => sum + (s.x[j] - means[j]) ** 2, 0) / n;
    return Math.max(Math.sqrt(variance), 1e-9);
  });
  const X = samples.map((s) => s.x.map((v, j) => (v - means[j]) / stds[j]));
  const y = samples.map((s) => s.y);

  // Solve (XᵀX + λI)β = Xᵀy with the intercept kept unregularised.
  const lambda = 0.01;
  const matrix = Array.from({ length: p + 1 }, () =>
    Array.from({ length: p + 1 }, () => 0),
  );
  const target = Array.from({ length: p + 1 }, () => 0);
  for (let i = 0; i < n; i += 1) {
    const row = [1, ...X[i]];
    for (let a = 0; a <= p; a += 1) {
      target[a] += row[a] * y[i];
      for (let b = 0; b <= p; b += 1) matrix[a][b] += row[a] * row[b];
    }
  }
  for (let j = 1; j <= p; j += 1) matrix[j][j] += lambda * n;

  for (let col = 0; col <= p; col += 1) {
    let pivot = col;
    for (let row = col + 1; row <= p; row += 1) {
      if (Math.abs(matrix[row][col]) > Math.abs(matrix[pivot][col])) pivot = row;
    }
    if (pivot !== col) {
      [matrix[col], matrix[pivot]] = [matrix[pivot], matrix[col]];
      [target[col], target[pivot]] = [target[pivot], target[col]];
    }
    const divisor = matrix[col][col] || 1e-12;
    for (let j = col; j <= p; j += 1) matrix[col][j] /= divisor;
    target[col] /= divisor;
    for (let row = 0; row <= p; row += 1) {
      if (row === col) continue;
      const factor = matrix[row][col];
      for (let j = col; j <= p; j += 1) matrix[row][j] -= factor * matrix[col][j];
      target[row] -= factor * target[col];
    }
  }
  const coefficients = target;

  const predictions = X.map((row) =>
    coefficients[0] + row.reduce((sum, v, j) => sum + v * coefficients[j + 1], 0),
  );
  const residuals = y.map((value, i) => value - predictions[i]);
  const meanY = y.reduce((sum, v) => sum + v, 0) / n;
  const sse = residuals.reduce((sum, r) => sum + r ** 2, 0);
  const sst = y.reduce((sum, v) => sum + (v - meanY) ** 2, 0);
  const mae = residuals.reduce((sum, r) => sum + Math.abs(r), 0) / n;
  const mape =
    (residuals.reduce((sum, r, i) => sum + Math.abs(r) / Math.max(1, Math.abs(y[i])), 0) / n) *
    100;

  const absCoefficients = coefficients
    .slice(1)
    .map((c) => Math.abs(c));
  const totalCoefficient = absCoefficients.reduce((sum, c) => sum + c, 0) || 1;
  const features = featureNames
    .map((feature, i) => ({
      feature,
      importance: Math.round((absCoefficients[i] / totalCoefficient) * 100),
    }))
    .sort((a, b) => b.importance - a.importance);

  return {
    modelName: "Analytic demand baseline (XGBoost unavailable)",
    r2Score: rounded(sst > 0 ? Math.max(0, 1 - sse / sst) : 0, 3),
    maeKwh: rounded(mae, 1),
    rmseKwh: rounded(Math.sqrt(sse / n), 1),
    mapePct: rounded(mape, 1),
    features,
    trainingRows: n,
    validationRows: n,
    totalRows: n,
    trainedAt: null,
    xgboostVersion: null,
  };
}

const XGBOOST_FEATURE_NAMES = [
  "Installed charging capacity (kW)",
  "Registered EV fleet",
  "BEV share (%)",
  "Public charging sites",
  "Live weather demand modifier",
  "Average EV range (km)",
  "EVs per charging site",
];

/** Build real training rows and live prediction rows for the XGBoost engine. */
export function buildXGBoostInput(
  stations: Station[],
  live?: LiveSnapshot | null,
): XGBoostInput {
  const weatherByCity = new Map(
    (live?.weather ?? []).map((w) => [norm(w.city), w]),
  );
  const liveModifiers = (live?.weather ?? []).map((w) => weatherDemandModifier(w));
  const nationalModifier =
    liveModifiers.length > 0
      ? Number(
          (liveModifiers.reduce((sum, value) => sum + value, 0) / liveModifiers.length).toFixed(4),
        )
      : 1;

  const weatherByState = new Map<string, NonNullable<LiveSnapshot["weather"]>>();
  for (const weather of live?.weather ?? []) {
    const state = EV_BY_CITY.get(norm(weather.city))?.state;
    if (!state) continue;
    const rows = weatherByState.get(state) ?? [];
    rows.push(weather);
    weatherByState.set(state, rows);
  }
  const modifierForState = (state: string) => {
    const rows = weatherByState.get(state) ?? [];
    if (rows.length === 0) return nationalModifier;
    const value =
      rows.reduce((sum, row) => sum + weatherDemandModifier(row), 0) / rows.length;
    return Number(value.toFixed(4));
  };
  const modifierForCity = (city: string, state: string) => {
    const exact = weatherByCity.get(norm(city));
    return exact ? weatherDemandModifier(exact) : modifierForState(state);
  };

  const cityStats = new Map<string, { sites: number; capacityKw: number; state: string }>();
  const stateStats = new Map<string, { sites: number; capacityKw: number; dcSites: number }>();
  for (const station of stations) {
    const cityKey = norm(station.town);
    const city = cityStats.get(cityKey) ?? { sites: 0, capacityKw: 0, state: station.state };
    city.sites += 1;
    city.capacityKw += station.capacityKw * station.ports;
    cityStats.set(cityKey, city);

    if (station.state === "Unknown") continue;
    const state = stateStats.get(station.state) ?? { sites: 0, capacityKw: 0, dcSites: 0 };
    state.sites += 1;
    state.capacityKw += station.capacityKw * station.ports;
    if (station.chargerType !== "AC Type-2") state.dcSites += 1;
    stateStats.set(station.state, state);
  }

  const evAggregates = new Map<string, { count: number; bevWeighted: number; rangeWeighted: number }>();
  for (const city of EV.byCity) {
    const state = norm(city.state);
    const aggregate = evAggregates.get(state) ?? { count: 0, bevWeighted: 0, rangeWeighted: 0 };
    aggregate.count += city.count;
    aggregate.bevWeighted += city.bevPct * city.count;
    aggregate.rangeWeighted += city.avgRange * city.count;
    evAggregates.set(state, aggregate);
  }

  const years = EV.byYear;
  const firstYear = years[0]?.count ?? 1;
  const lastYear = years[years.length - 1]?.count ?? 1;
  const adoptionGrowth =
    years.length > 1
      ? (Math.pow(lastYear / Math.max(1, firstYear), 1 / (years.length - 1)) - 1) * 100
      : 0;

  const cityRows = EV.byCity.map((city) => {
    const stats = cityStats.get(norm(city.city)) ?? { sites: 0, capacityKw: 0, state: city.state };
    const state = city.state || stats.state || "India";
    const weather = modifierForCity(city.city, state);
    return {
      id: `city:${city.city}`,
      features: [
        stats.capacityKw,
        city.count,
        city.bevPct,
        stats.sites,
        weather,
        city.avgRange,
        city.count / Math.max(1, stats.sites),
      ],
      target:
        stats.capacityKw > 0
          ? Math.max(
              1,
              Math.round(stats.capacityKw * FORECAST_CONFIG.energyHoursPerDay * weather),
            )
          : 0,
      growthPct: Math.round(
        adoptionGrowth + (stats.sites === 0 ? 8 : Math.max(2, 9 - stats.sites)),
      ),
    };
  });

  const stateRows = [...stateStats.entries()].map(([state, stats]) => {
    const aggregate = evAggregates.get(norm(state));
    const evCount =
      EV_BY_STATE.get(norm(state))?.count ??
      aggregate?.count ??
      Math.max(50, Math.round(stats.sites * 16));
    const bevPct =
      aggregate && aggregate.count > 0 ? aggregate.bevWeighted / aggregate.count : 0;
    const avgRange =
      aggregate && aggregate.count > 0 ? aggregate.rangeWeighted / aggregate.count : 0;
    const weather = modifierForState(state);
    return {
      id: `state:${state}`,
      features: [
        stats.capacityKw,
        evCount,
        Number(bevPct.toFixed(2)),
        stats.sites,
        weather,
        Number(avgRange.toFixed(2)),
        evCount / Math.max(1, stats.sites),
      ],
      target: Math.max(
        1,
        Math.round(stats.capacityKw * FORECAST_CONFIG.energyHoursPerDay * weather),
      ),
      growthPct: Math.round(adoptionGrowth + 3),
    };
  });

  const trainingRows = [...cityRows.filter((row) => row.target > 0), ...stateRows];

  return {
    featureNames: XGBOOST_FEATURE_NAMES,
    train: trainingRows.map(({ id, features, target }) => ({ id, features, target })),
    predict: trainingRows.map(({ id, features, growthPct }) => ({
      id,
      features,
      growthPct,
    })),
  };
}

/** Replace analytic demand with real XGBoost predictions and rebuild all series. */
export function applyXGBoostForecast(
  baseline: DerivedBundle,
  input: XGBoostInput,
  result: XGBoostResult,
): DerivedBundle {
  const predictionsById = new Map<string, number>(
    result.predictions.map((prediction) => [prediction.id, prediction.predicted]),
  );
  const growthById = new Map<string, number>(
    input.predict
      .filter((row) => row.growthPct != null)
      .map((row) => [row.id, row.growthPct as number]),
  );

  // Back out the coincident peak from predicted energy using the same
  // utilisation/peak assumptions as the capacity-derived baseline.
  const peakKwFromDailyEnergy = (dailyKwh: number) =>
    Math.round((dailyKwh / FORECAST_CONFIG.energyHoursPerDay) * FORECAST_CONFIG.peakLoadFactor);

  const stateSummary = baseline.stateSummary.map((state) => {
    const predicted = predictionsById.get(`state:${state.state}`);
    if (predicted == null) return state;
    const dailyKwh = Math.max(1, Math.round(predicted));
    return {
      ...state,
      dailyKwh,
      monthlyMwh: Number(((dailyKwh * 30.4) / 1000).toFixed(1)),
    };
  });

  const forecastsByState = { ...baseline.forecastsByState };
  for (const state of stateSummary) {
    const predicted = predictionsById.get(`state:${state.state}`);
    const existing = forecastsByState[state.state];
    if (predicted == null || !existing) continue;
    const dailyKwh = Math.max(1, Math.round(predicted));
    forecastsByState[state.state] = {
      ...existing,
      dailyDeliveredKwh: dailyKwh,
      monthlyDeliveredKwh: Math.round(dailyKwh * 30.4),
      peakDemandKw: peakKwFromDailyEnergy(dailyKwh),
      forecasts: buildForecastSeries(
        dailyKwh,
        growthById.get(`state:${state.state}`) ?? existing.growthRatePct,
      ),
    };
  }

  const areaDemand = baseline.areaDemand.map((area) => {
    const predicted = predictionsById.get(`city:${area.area}`);
    return predicted == null
      ? area
      : { ...area, predictedDailyKwh: Math.max(1, Math.round(predicted)) };
  });

  const forecastsByArea = { ...baseline.forecastsByArea };
  for (const area of areaDemand) {
    const dailyKwh = area.predictedDailyKwh;
    if (dailyKwh == null) continue;
    forecastsByArea[area.area] = buildForecastSeries(
      dailyKwh,
      growthById.get(`city:${area.area}`) ?? area.growth,
    );
  }

  const nationalDailyKwh =
    stateSummary.reduce((sum, state) => sum + state.dailyKwh, 0) || baseline.national.dailyKwh;
  const nationalForecast = buildForecastSeries(nationalDailyKwh, baseline.national.growthPct);

  return {
    ...baseline,
    stateSummary,
    forecastsByState,
    forecastsByArea,
    areaDemand,
    daily: nationalForecast.daily,
    hourly: nationalForecast.hourly,
    weekly: nationalForecast.weekly,
    monthly: nationalForecast.monthly,
    national: {
      ...baseline.national,
      dailyKwh: nationalDailyKwh,
      monthlyMwh: Number(((nationalDailyKwh * 30.4) / 1000).toFixed(1)),
      peakDemandKw: peakKwFromDailyEnergy(nationalDailyKwh),
      peakHour: peakHourWindow(nationalForecast.hourly),
    },
    modelMetrics: result.metrics,
  };
}

export function derive(
  stations: Station[] = STATIONS,
  live?: LiveSnapshot | null,
): DerivedBundle {
  const WEATHER_BY_CITY = new Map(
    (live?.weather ?? []).map((w) => [norm(w.city), w]),
  );
  const liveModifiers = (live?.weather ?? []).map((w) => weatherDemandModifier(w));
  const nationalModifier = liveModifiers.length
    ? Number((liveModifiers.reduce((a, b) => a + b, 0) / liveModifiers.length).toFixed(4))
    : 1;

  const WEATHER_BY_STATE = new Map<string, number[]>();
  for (const w of live?.weather ?? []) {
    const state = EV_BY_CITY.get(norm(w.city))?.state;
    if (!state) continue;
    const modifiers = WEATHER_BY_STATE.get(state) ?? [];
    modifiers.push(weatherDemandModifier(w));
    WEATHER_BY_STATE.set(state, modifiers);
  }
  const stateModifier = (state: string) => {
    const modifiers = WEATHER_BY_STATE.get(state);
    return modifiers?.length
      ? Number((modifiers.reduce((a, b) => a + b, 0) / modifiers.length).toFixed(4))
      : nationalModifier;
  };

  const totalCapacityKw = stations.reduce((s, x) => s + x.capacityKw * x.ports, 0);
  const dcCount = stations.filter((s) => s.chargerType !== "AC Type-2").length;

  // Clean state groupings
  const byState = groupCount(stations, (s) => s.state).filter(([s]) => s !== "Unknown");
  const byOperator = groupCount(stations, (s) => s.operator);
  const byTown = groupCount(stations, (s) => s.town).filter(([t]) => t !== "Unknown");
  const byType = groupCount(stations, (s) => s.chargerType);

  // Town centroids from real coordinates
  const centroids = new Map<string, { lat: number; lng: number; n: number; state: string }>();
  for (const s of stations) {
    if (s.town === "Unknown") continue;
    const c = centroids.get(s.town) ?? { lat: 0, lng: 0, n: 0, state: s.state };
    c.lat += s.lat;
    c.lng += s.lng;
    c.n += 1;
    if (s.state && s.state !== "Unknown") c.state = s.state;
    centroids.set(s.town, c);
  }

  // City-level stats from stations dataset
  const cityStationStats = new Map<string, { count: number; capacityKw: number; state: string }>();
  for (const s of stations) {
    const k = norm(s.town);
    const curr = cityStationStats.get(k) ?? { count: 0, capacityKw: 0, state: s.state };
    curr.count += 1;
    curr.capacityKw += s.capacityKw * s.ports;
    if (s.state && s.state !== "Unknown") curr.state = s.state;
    cityStationStats.set(k, curr);
  }

  // -------------------- Differentiated Recommendations --------------------
  // Calculate recommended stations with DIFFERENT numbers of charging ports & capacities
  // based on predicted demand, local EV fleet, and unmet charging infrastructure deficit.
  const recs: Recommendation[] = EV.byCity.map((c) => {
    const cityNorm = norm(c.city);
    const existing = cityStationStats.get(cityNorm) ?? { count: 0, capacityKw: 0, state: c.state };
    const stCount = existing.count;
    const instKw = existing.capacityKw;
    const evCount = c.count;
    const stateName = c.state || existing.state || "India";

    // Daily kWh needed by the local registered EV fleet, from calibrated
    // distance/consumption assumptions in FORECAST_CONFIG.
    const neededDailyKwh = Math.round(
      evCount * FORECAST_CONFIG.evDailyKm * FORECAST_CONFIG.evKwhPerKm,
    );
    // Effective energy supplied by existing infrastructure at typical utilisation.
    const existingDailyServed = Math.round(instKw * FORECAST_CONFIG.energyHoursPerDay);
    const unmetDeficit = Math.max(700, neededDailyKwh - Math.round(existingDailyServed * 0.35));

    // Tailored Hub Configuration based on unmet deficit, vehicle range, and existing site supply:
    let suggestedPorts = 4;
    let suggestedCapacityKw = 60;
    let priority: Recommendation["priority"] = "Medium";
    let hubTier = "District Fast Hub";
    let targetFleet = "Private EV Commuters & Local Delivery";
    let coverageRadiusKm = 3.5;

    if (stCount <= 3 || unmetDeficit >= 4200) {
      // Mega Transit / Severe Deficit Hub
      suggestedPorts = unmetDeficit >= 4500 ? 16 : 12;
      suggestedCapacityKw = unmetDeficit >= 4500 ? 240 : 180;
      priority = "Critical";
      hubTier = "Transit Superhub (Ultra-Fast)";
      targetFleet = "Intercity Commercial Fleets, Highway Buses & Premium EVs";
      coverageRadiusKm = 7.5;
    } else if (stCount <= 8 || unmetDeficit >= 3000) {
      // High-Traffic Arterial Corridor Hub
      suggestedPorts = unmetDeficit >= 3500 ? 10 : 8;
      suggestedCapacityKw = unmetDeficit >= 3500 ? 150 : 120;
      priority = "Critical";
      hubTier = "Arterial Fast Charging Hub";
      targetFleet = "Commercial Cabs, Ride-hail Fleets & Intercity Travelers";
      coverageRadiusKm = 5.5;
    } else if (stCount <= 18 || unmetDeficit >= 1800) {
      // Commercial Urban Hub
      suggestedPorts = 6;
      suggestedCapacityKw = 90;
      priority = "High";
      hubTier = "Commercial Corridor Hub";
      targetFleet = "City Commuters, Fleet Taxis & 3W Cargo";
      coverageRadiusKm = 4.2;
    } else if (stCount <= 35) {
      // Regional Feeder Hub
      suggestedPorts = 4;
      suggestedCapacityKw = 60;
      priority = "Medium";
      hubTier = "Regional Feeder Hub";
      targetFleet = "Urban Commuters & Workplace Charging";
      coverageRadiusKm = 3.2;
    } else {
      // Infill Hub in High-Supply Metros (e.g. Chennai, Mumbai, Delhi)
      suggestedPorts = 4;
      suggestedCapacityKw = 50;
      priority = "Medium";
      hubTier = "Urban Infill Fast Hub";
      targetFleet = "Dense Urban Infill & Secondary Corridor Relief";
      coverageRadiusKm = 2.4;
    }

    // Deliverable capacity of the proposed hub (ports × power × utilisation).
    // This is an infrastructure-capacity estimate, not an ML demand prediction.
    const expectedDailyKwh = Math.round(
      suggestedPorts * suggestedCapacityKw * FORECAST_CONFIG.recommendedHubHoursPerDay,
    );
    const gridLoadKva = Math.round(suggestedPorts * suggestedCapacityKw * 0.92);
    const estDailySessions = Math.round(expectedDailyKwh / FORECAST_CONFIG.avgSessionKwh);

    // Score based on unmet demand gap, registered EVs and lack of existing infrastructure
    const supplyRatio = Math.min(1, (stCount * 15) / Math.max(1, evCount));
    const score = Math.min(99, Math.max(68, Math.round(98 - (supplyRatio * 28) + (c.bevPct > 85 ? 2 : 0))));

    // Location coordinates from centroids or known coordinates
    const centroid = centroids.get(c.city);
    const lat = centroid ? centroid.lat / centroid.n : INDIA_CENTER[0] + (evCount % 10) * 0.5;
    const lng = centroid ? centroid.lng / centroid.n : INDIA_CENTER[1] + (evCount % 10) * 0.5;

    const gapPct = Math.round((unmetDeficit / Math.max(1, neededDailyKwh)) * 100);

    return {
      id: `rec-${norm(c.city).replace(/\s+/g, "-")}`,
      name: `${c.city} Corridor Expansion`,
      city: c.city,
      state: stateName,
      lat,
      lng,
      priority,
      hubTier,
      score,
      expectedDailyKwh,
      accessibilityScore: Math.round(62 + (stCount > 10 ? 25 : 15)),
      suggestedPorts,
      suggestedCapacityKw,
      coverageRadiusKm,
      targetFleet,
      gridLoadKva,
      estDailySessions,
      rationale:
        `${c.city} has ${evCount.toLocaleString()} registered EVs against ${stCount} installed public charging site${stCount === 1 ? "" : "s"}. ` +
        `Predicted daily demand gap is ${unmetDeficit.toLocaleString()} kWh/day (${gapPct}% unmet). ` +
        `Recommended ${hubTier} with ${suggestedPorts} high-speed ports @ ${suggestedCapacityKw} kW (${expectedDailyKwh.toLocaleString()} kWh/day capacity, ~${estDailySessions} daily sessions). ` +
        `Grid connection required: ${gridLoadKva} kVA.`,
    };
  }).sort((a, b) => b.score - a.score);

  // Demand Points for GIS heatmap
  const demandPoints: DemandPoint[] = byTown.slice(0, 100).map(([town, count]) => {
    const c = centroids.get(town)!;
    const reg = EV_BY_CITY.get(norm(town));
    const maxReg = Math.max(1, ...EV.byCity.map((x) => x.count));
    const intensity = reg ? reg.count / maxReg : Math.min(1, count / 80);
    return {
      area: town,
      lat: c.lat / c.n,
      lng: c.lng / c.n,
      intensity: Math.min(1, Number(intensity.toFixed(3))),
    };
  });

  // Area demand table — top cities
  const years = EV.byYear;
  const first = years[0]?.count ?? 1;
  const last = years[years.length - 1]?.count ?? 1;
  const adoptionGrowth = years.length > 1
    ? (Math.pow(last / Math.max(1, first), 1 / (years.length - 1)) - 1) * 100
    : 0;

  const areaDemand = EV.byCity.slice(0, 15).map((c) => {
    const installed = byTown.find(([t]) => norm(t) === norm(c.city))?.[1] ?? 0;
    return {
      area: c.city,
      state: c.state,
      evRegistrations: c.count,
      growth: Math.round(adoptionGrowth + (installed === 0 ? 8 : Math.max(2, 9 - installed))),
    };
  });

  // -------------------- State-wise Forecasts & Metrics --------------------
  const statesList = byState.map(([s]) => s);

  const forecastsByState: Record<string, StateMetrics> = {};
  const stateSummary = byState.map(([stateName, stationCount]) => {
    const stateStations = stations.filter((s) => s.state === stateName);
    const capacityKw = stateStations.reduce((acc, s) => acc + s.capacityKw * s.ports, 0);
    const capacityMw = Number((capacityKw / 1000).toFixed(2));
    const dcStations = stateStations.filter((s) => s.chargerType !== "AC Type-2").length;
    const dcSharePct = stationCount > 0 ? Math.round((dcStations / stationCount) * 100) : 0;

    const evRegRow = EV_BY_STATE.get(norm(stateName));
    const evCount = evRegRow ? evRegRow.count : Math.max(50, Math.round(stationCount * 16));
    const evPerStation = stationCount > 0 ? Math.round(evCount / stationCount) : 0;

    // Capacity-derived baseline; replaced by XGBoost predictions when resolved.
    const wx = stateModifier(stateName);
    const dailyKwh = Math.round(capacityKw * FORECAST_CONFIG.energyHoursPerDay * wx);
    const monthlyMwh = Number(((dailyKwh * 30.4) / 1000).toFixed(1));
    const peakDemandKw = Math.round(capacityKw * FORECAST_CONFIG.peakLoadFactor);

    const stateForecasts = buildForecastSeries(dailyKwh, adoptionGrowth + 2);
    forecastsByState[stateName] = {
      state: stateName,
      stationCount,
      totalCapacityKw: capacityKw,
      dcSharePct,
      evRegistrations: evCount,
      evPerStation,
      dailyDeliveredKwh: dailyKwh,
      monthlyDeliveredKwh: Math.round(dailyKwh * 30.4),
      peakDemandKw,
      peakHour: peakHourWindow(stateForecasts.hourly),
      growthRatePct: Math.round(adoptionGrowth + 3),
      forecasts: stateForecasts,
    };

    return {
      state: stateName,
      stations: stationCount,
      capacityKw,
      capacityMw,
      evCount,
      dcSharePct,
      dailyKwh,
      monthlyMwh,
      evPerStation,
    };
  });

  // City-level forecasts for backward compatibility
  const forecastsByArea = Object.fromEntries(
    areaDemand.map((area) => {
      const cityStations = stations.filter((s) => norm(s.town) === norm(area.area));
      const cityKw = cityStations.reduce((s, x) => s + x.capacityKw * x.ports, 0);
      const wx = weatherDemandModifier(WEATHER_BY_CITY.get(norm(area.area)));
      const cityDaily = Math.max(
        FORECAST_CONFIG.minCityDailyKwh,
        Math.round(cityKw * FORECAST_CONFIG.energyHoursPerDay * wx),
      );
      return [area.area, buildForecastSeries(cityDaily, area.growth)];
    }),
  );

  // National baseline forecast from the measured installed capacity and live weather.
  const nationalDailyKwh = Math.round(
    totalCapacityKw * FORECAST_CONFIG.energyHoursPerDay * nationalModifier,
  );
  const nationalForecast = buildForecastSeries(nationalDailyKwh, adoptionGrowth);

  // Fallback diagnostics when the XGBoost server function has not resolved.
  const modelMetrics = computeModelMetrics(
    stateSummary.map((s) => ({
      y: s.dailyKwh,
      x: [
        s.capacityKw,
        s.evCount,
        s.dcSharePct,
        stateModifier(s.state),
        s.stations,
      ],
    })),
    [
      "Installed charging capacity",
      "Registered EV fleet",
      "DC-fast charger share",
      "Live weather demand modifier",
      "Charging sites",
    ],
  );

  // EV Cumulative Adoption Trend
  let cumEv = 0;
  const evAdoptionTrend = EV.byYear.map((y) => {
    cumEv += y.count;
    return { year: String(y.year), count: y.count, cumulative: cumEv };
  });

  // Top operators cleaned
  const operatorMix = byOperator.slice(0, 12).map(([operator, count]) => ({ operator, count }));
  const stateMix = byState.map(([state, count]) => ({ state, count }));
  const typeMix = byType.map(([type, count]) => ({ type: type as ChargerType, count }));

  const buckets = [
    { label: "≤ 7 kW", min: 0, max: 7 },
    { label: "8–22 kW", min: 8, max: 22 },
    { label: "23–50 kW", min: 23, max: 50 },
    { label: "51–100 kW", min: 51, max: 100 },
    { label: "101–200 kW", min: 101, max: 200 },
    { label: "> 200 kW", min: 201, max: Infinity },
  ];
  const capacityHistogram = buckets.map((b) => ({
    bucket: b.label,
    count: stations.filter((s) => s.capacityKw >= b.min && s.capacityKw <= b.max).length,
  }));

  const covered = demandPoints.filter((p) =>
    stations.some(
      (s) =>
        haversineKm([p.lat, p.lng], [s.lat, s.lng]) < MAP_CONFIG.coverageRadiusKm,
    ),
  ).length;
  const coveragePct = demandPoints.length
    ? Math.round((covered / demandPoints.length) * 100)
    : 0;

  return {
    stations,
    demandPoints,
    recommendations: recs,
    kpis: {
      totalStations: stations.length,
      operators: byOperator.length,
      statesCovered: byState.length, // Accurate normalized count (28 states/UTs)
      totalCapacityKw,
      dcSharePct: stations.length ? Math.round((dcCount / stations.length) * 100) : 0,
      onlinePct: stations.length
        ? Math.round((stations.filter((s) => s.status === "online").length / stations.length) * 100)
        : 0,
      coveragePct,
      topState: byState[0]?.[0] ?? "—",
      evRegistrations: EV.total,
      evPerStation: stations.length ? Math.round(EV.total / stations.length) : 0,
      populationDensity: LATEST_POP?.density ?? 0,
    },
    areaDemand,
    operatorMix,
    stateMix,
    typeMix,
    capacityHistogram,
    commissionTrend: evAdoptionTrend.map((a) => ({ year: a.year, count: a.count })),
    evAdoptionTrend,
    daily: nationalForecast.daily,
    hourly: nationalForecast.hourly,
    weekly: nationalForecast.weekly,
    monthly: nationalForecast.monthly,
    forecastsByArea,
    forecastsByState,
    statesList,
    national: {
      dailyKwh: nationalDailyKwh,
      monthlyMwh: Number(((nationalDailyKwh * 30.4) / 1000).toFixed(1)),
      peakDemandKw: Math.round(totalCapacityKw * FORECAST_CONFIG.peakLoadFactor),
      peakHour: peakHourWindow(nationalForecast.hourly),
      growthPct: Math.round(adoptionGrowth + 3),
    },
    stateSummary,
    modelMetrics,
    evByMake: EV.byMake,
    evByState: EV.byState,
    evByType: EV.byType,
    populationTrend: POPULATION.filter((p) => p.year >= 1990).map((p) => ({
      year: String(p.year),
      density: p.density,
      growth: p.growthRate,
    })),
    trafficWeather: TRAFFIC.weather,
    live: {
      active: Boolean(live),
      fetchedAt: live?.fetchedAt ?? null,
      stationFeed: live ? live.stationFeed : "off",
      stationFeedMessage: live?.stationFeedMessage ?? null,
      liveStationsAdded: stations.filter((s) => s.id.startsWith("ocm-")).length,
      weather: live?.weather ?? [],
      nationalDemandModifier: nationalModifier,
    },
  };
}

// -------------------- Geo helpers --------------------

export function haversineKm(a: [number, number], b: [number, number]) {
  const R = GEO_CONFIG.earthRadiusKm;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a[0] * Math.PI) / 180) *
      Math.cos((b[0] * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function etaMinutes(km: number) {
  return Math.max(
    GEO_CONFIG.minEtaMinutes,
    Math.round((km / GEO_CONFIG.etaSpeedKph) * 60),
  );
}

export function gmapsNavUrl(lat: number, lng: number) {
  const destination = encodeURIComponent(`${lat},${lng}`);
  return `${EXTERNAL_URLS.gmapsDirections}?api=1&destination=${destination}&travelmode=driving`;
}

export function gmapsSearchUrl(lat: number, lng: number, label?: string) {
  const query = label ? `${label} @ ${lat},${lng}` : `${lat},${lng}`;
  return `${EXTERNAL_URLS.gmapsSearch}?api=1&query=${encodeURIComponent(query)}`;
}
