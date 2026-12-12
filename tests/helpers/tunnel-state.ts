// tests/helpers/tunnel-state.ts
//
// Wait for saved tunnels to reach a state in a daemon running in this process.

import type { TunnelManager } from "../../src/tunnels/manager";
import type { TunnelState } from "../../src/tunnels/states";

/** Resolve once every named tunnel is in `state`. Subscribes first, then checks, so no event is missed. */
export function waitForState(manager: TunnelManager, names: string[], state: TunnelState, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = (): boolean => names.every((n) => manager.get(n).state === state);
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for ${names.join(",")} to be ${state}; now ${names.map((n) => manager.get(n).state).join(",")}`));
    }, timeoutMs);
    const off = manager.onEvent(() => {
      if (!ok()) return;
      clearTimeout(timer);
      off();
      resolve();
    });
    if (ok()) {
      clearTimeout(timer);
      off();
      resolve();
    }
  });
}
