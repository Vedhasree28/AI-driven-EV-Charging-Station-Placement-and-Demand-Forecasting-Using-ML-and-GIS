// Real XGBoost training + inference. The model is fitted server-side with the
// upstream XGBoost engine compiled to WebAssembly (@wlearn/xgboost), using the
// project's real station/EV/weather-derived features.
import { createServerFn } from "@tanstack/react-start";
import { ML_CONFIG } from "@/lib/config";
import type { ModelMetrics } from "@/lib/ev-data";

export interface XGBoostFeatureRow {
  id: string;
  features: number[];
  target?: number;
  growthPct?: number;
}

export interface XGBoostInput {
  featureNames: string[];
  train: XGBoostFeatureRow[];
  predict: XGBoostFeatureRow[];
}

export interface XGBoostPrediction {
  id: string;
  predicted: number;
}

export interface XGBoostResult {
  predictions: XGBoostPrediction[];
  metrics: ModelMetrics;
  trainedAt: string;
  xgboostVersion: string;
}

interface Sample {
  x: number[];
  y: number;
}

const MAX_TRAIN_ROWS = 1000;
const MAX_PREDICT_ROWS = 1000;

function rounded(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function shuffleIndices(length: number): number[] {
  const indices = Array.from({ length }, (_, i) => i);
  let seed = 42;
  for (let i = indices.length - 1; i > 0; i -= 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices;
}

function regressionMetrics(actual: number[], predicted: number[]) {
  const n = Math.min(actual.length, predicted.length);
  if (n === 0) {
    return { r2Score: 0, maeKwh: 0, rmseKwh: 0, mapePct: 0 };
  }
  const mean = actual.slice(0, n).reduce((sum, value) => sum + value, 0) / n;
  let sse = 0;
  let sst = 0;
  let absoluteError = 0;
  let absolutePercentageError = 0;
  for (let i = 0; i < n; i += 1) {
    const residual = actual[i] - predicted[i];
    sse += residual ** 2;
    sst += (actual[i] - mean) ** 2;
    absoluteError += Math.abs(residual);
    absolutePercentageError += Math.abs(residual) / Math.max(1, Math.abs(actual[i]));
  }
  return {
    r2Score: rounded(sst > 0 ? 1 - sse / sst : 0, 3),
    maeKwh: rounded(absoluteError / n, 1),
    rmseKwh: rounded(Math.sqrt(sse / n), 1),
    mapePct: rounded((absolutePercentageError / n) * 100, 1),
  };
}

function featureImportances(
  booster: import("@wlearn/xgboost").Booster,
  featureNames: string[],
): { feature: string; importance: number }[] {
  let model: {
    learner?: {
      gradient_booster?: {
        model?: {
          trees?: {
            left_children?: number[];
            split_indices?: number[];
            loss_changes?: number[];
          }[];
        };
      };
    };
  };
  try {
    model = JSON.parse(new TextDecoder().decode(booster.saveModel("json")));
  } catch {
    return featureNames.map((feature) => ({ feature, importance: 0 }));
  }

  const gains = new Array<number>(featureNames.length).fill(0);
  const trees = model.learner?.gradient_booster?.model?.trees ?? [];
  for (const tree of trees) {
    const left = tree.left_children ?? [];
    const splits = tree.split_indices ?? [];
    const changes = tree.loss_changes ?? [];
    for (let node = 0; node < left.length; node += 1) {
      const featureIndex = splits[node];
      if (left[node] === -1 || featureIndex == null || featureIndex < 0) continue;
      if (featureIndex >= gains.length) continue;
      gains[featureIndex] += Math.abs(changes[node] ?? 0);
    }
  }

  const total = gains.reduce((sum, gain) => sum + gain, 0);
  const raw = total > 0
    ? gains.map((gain) => (gain / total) * 100)
    : gains.map(() => 100 / Math.max(1, gains.length));
  const importances = raw.map((value) => Math.round(value));
  const difference = 100 - importances.reduce((sum, value) => sum + value, 0);
  if (difference !== 0 && importances.length > 0) {
    const largest = raw.indexOf(Math.max(...raw));
    importances[largest] = Math.max(0, importances[largest] + difference);
  }

  return featureNames
    .map((feature, i) => ({ feature, importance: importances[i] ?? 0 }))
    .sort((a, b) => b.importance - a.importance);
}

export const runXGBoostForecast = createServerFn({ method: "POST" })
  .validator((input: XGBoostInput): XGBoostInput => {
    const cleanRows = (rows: XGBoostFeatureRow[] | undefined, requireTarget: boolean) =>
      (Array.isArray(rows) ? rows : [])
        .filter(
          (row) =>
            row &&
            typeof row.id === "string" &&
            Array.isArray(row.features) &&
            row.features.length > 0 &&
            row.features.every((value) => Number.isFinite(value)) &&
            (!requireTarget || (Number.isFinite(row.target) && (row.target ?? 0) > 0)),
        )
        .slice(0, requireTarget ? MAX_TRAIN_ROWS : MAX_PREDICT_ROWS)
        .map((row) => ({
          id: row.id,
          features: row.features.map((value) => Number(value)),
          target: Number.isFinite(row.target) ? Number(row.target) : undefined,
          growthPct: Number.isFinite(row.growthPct) ? Number(row.growthPct) : undefined,
        }));

    return {
      featureNames:
        Array.isArray(input?.featureNames) && input.featureNames.length > 0
          ? input.featureNames.map(String)
          : [],
      train: cleanRows(input?.train, true),
      predict: cleanRows(input?.predict, false),
    };
  })
  .handler(async ({ data }): Promise<XGBoostResult> => {
    // @wlearn/xgboost ships CommonJS Emscripten glue that resolves its WASM
    // asset through __dirname. Provide that Node global when the package is
    // bundled into the ESM server output, where it is otherwise undefined.
    const nodeGlobals = globalThis as typeof globalThis & {
      __dirname?: string;
      __filename?: string;
    };
    if (typeof nodeGlobals.__dirname === "undefined") {
      nodeGlobals.__dirname = process.cwd();
    }
    if (typeof nodeGlobals.__filename === "undefined") {
      nodeGlobals.__filename = "xgboost.js";
    }

    const { DMatrix, Booster, loadXGB } = await import("@wlearn/xgboost");
    await loadXGB();

    const featureCount = data.featureNames.length;
    const samples: Sample[] = data.train
      .filter((row) => row.features.length === featureCount && row.target != null)
      .map((row) => ({ x: row.features, y: Number(row.target) }));

    if (samples.length < ML_CONFIG.minTrainingRows) {
      throw new Error(
        `XGBoost needs at least ${ML_CONFIG.minTrainingRows} valid training samples`,
      );
    }

    const params = {
      objective: "reg:squarederror",
      eval_metric: "rmse",
      max_depth: ML_CONFIG.maxDepth,
      eta: ML_CONFIG.eta,
      lambda: ML_CONFIG.lambda,
      subsample: ML_CONFIG.subsample,
      colsample_bytree: ML_CONFIG.colsampleByTree,
      tree_method: "hist",
      verbosity: 0,
    };

    const fit = (rows: Sample[]) => {
      const matrix = new DMatrix(
        rows.map((row) => row.x),
        { label: rows.map((row) => row.y) },
      );
      const booster = new Booster(params, [matrix]);
      for (let round = 0; round < ML_CONFIG.numRound; round += 1) {
        booster.update(matrix, round);
      }
      return { matrix, booster };
    };

    const predict = (
      booster: import("@wlearn/xgboost").Booster,
      rows: { x: number[] }[],
    ) => {
      if (rows.length === 0) return [] as number[];
      const matrix = new DMatrix(rows.map((row) => row.x));
      const values = booster.predict(matrix);
      matrix.dispose();
      return Array.from(values).map((value) => Math.max(1, Number(value.toFixed(1))));
    };

    // Hold out a deterministic slice for honest out-of-sample diagnostics.
    const indices = shuffleIndices(samples.length);
    const validationCount = Math.max(
      2,
      Math.round(samples.length * ML_CONFIG.validationRatio),
    );
    const validation = indices
      .slice(0, validationCount)
      .map((index) => samples[index]);
    const training = indices
      .slice(validationCount)
      .map((index) => samples[index]);

    const validationFit = fit(training.length >= ML_CONFIG.minTrainingRows ? training : samples);
    const validationPredictions = predict(
      validationFit.booster,
      validation.length > 0 ? validation : training,
    );
    const validationActual = (validation.length > 0 ? validation : training).map(
      (row) => row.y,
    );
    const scores = regressionMetrics(validationActual, validationPredictions);
    validationFit.booster.dispose();
    validationFit.matrix.dispose();

    // Refit on every real sample before producing the live forecasts.
    const finalFit = fit(samples);
    const features = featureImportances(finalFit.booster, data.featureNames);
    const predictRows = data.predict.filter(
      (row) => row.features.length === featureCount,
    );
    const predictions = predict(
      finalFit.booster,
      predictRows.map((row) => ({ x: row.features })),
    );
    finalFit.booster.dispose();
    finalFit.matrix.dispose();

    const trainedAt = new Date().toISOString();
    const metrics: ModelMetrics = {
      modelName: ML_CONFIG.modelName,
      ...scores,
      features,
      trainingRows: training.length,
      validationRows: validationActual.length,
      totalRows: samples.length,
      trainedAt,
      xgboostVersion: ML_CONFIG.xgboostVersion,
    };

    return {
      predictions: predictions.map((predicted, index) => ({
        id: predictRows[index].id,
        predicted,
      })),
      metrics,
      trainedAt,
      xgboostVersion: ML_CONFIG.xgboostVersion,
    };
  });
