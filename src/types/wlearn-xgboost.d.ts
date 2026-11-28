declare module "@wlearn/xgboost" {
  export interface DMatrixOptions {
    label?: number[] | Float64Array | Float32Array;
    nrow?: number;
    ncol?: number;
    missing?: number;
  }

  export class DMatrix {
    constructor(data: number[][] | Float64Array | Float32Array, options?: DMatrixOptions);
    setLabel(labels: number[] | Float64Array | Float32Array): void;
    dispose(): void;
  }

  export type BoosterParams = Record<string, string | number | boolean>;

  export class Booster {
    constructor(params: BoosterParams, cache?: DMatrix[]);
    setParam(name: string, value: string | number | boolean): void;
    update(dtrain: DMatrix, iteration: number): void;
    predict(dtest: DMatrix): Float32Array;
    saveModel(format?: "ubj" | "json"): Uint8Array;
    dispose(): void;
  }

  export function loadXGB(): Promise<unknown>;
}
