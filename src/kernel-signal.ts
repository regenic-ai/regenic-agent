import { AsyncLocalStorage } from "node:async_hooks";

const kernelSignal = new AsyncLocalStorage<AbortSignal>();

/** Bind the current kernel HTTP call to the runtime abort signal. */
export function runWithKernelSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return kernelSignal.run(signal, work);
}

export function currentKernelSignal(): AbortSignal | undefined {
  return kernelSignal.getStore();
}
