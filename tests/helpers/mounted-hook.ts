import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

type ActCallback = () => void | Promise<void>;

export interface MountedHook<T> {
  readonly current: T;
  act(callback: ActCallback): Promise<void>;
  flush(): Promise<void>;
  unmount(): Promise<void>;
}

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const mountedHooks = new Set<MountedHook<unknown>>();

/** Desmonta todos os hooks montados (evita listeners/timers vazando entre testes). */
export async function unmountMountedHooks(): Promise<void> {
  const hooks = [...mountedHooks];
  mountedHooks.clear();
  for (const hook of hooks) await hook.unmount();
}

/**
 * Monta um hook real com `createRoot`/`act` (sem mocks de React). O helper só expõe o último
 * valor retornado pelo hook e permite disparar atualizações/eventos dentro de `act`.
 */
export function mountHook<T>(useHook: () => T, options: { strict?: boolean } = {}): MountedHook<T> {
  let current!: T;
  function Probe() {
    current = useHook();
    return null;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  const probe = createElement(Probe);

  act(() => {
    root.render(options.strict ? createElement(StrictMode, null, probe) : probe);
  });

  const mounted: MountedHook<T> = {
    get current() { return current; },
    async act(callback) {
      await act(async () => { await callback(); });
    },
    async flush() {
      await act(async () => {
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      });
    },
    async unmount() {
      mountedHooks.delete(mounted as MountedHook<unknown>);
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
  mountedHooks.add(mounted as MountedHook<unknown>);
  return mounted;
}
