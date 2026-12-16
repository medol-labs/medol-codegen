import { useEffect, useRef, useState } from "react";
import { useAppExtensions } from "../domain/app-extensions";
import { backendModules } from "./resources";
import { getAppConfig } from "./app-config";
import { AUTH_STATE_CHANGE_EVENT, authHeaders, currentObservationSession } from "./api-auth";
import { unauthorized, refreshQueue, createInteraction, type InteractionStatus, parseInteractionConfig, updates, type InteractionOptions } from "./interaction-core";

export { ObservationError } from "./interaction-core";
export type { InteractionOptions, InteractionPolicy, InteractionStatus } from "./interaction-core";

function loadConfig() {
  try {
    return parseInteractionConfig(getAppConfig("VITE_INTERACTION_CONFIG"));
  } catch (error) {
    console.warn("Invalid VITE_INTERACTION_CONFIG, automatic refresh disabled", error);
    return { default: { mode: "MANUAL" as const } };
  }
}

const client = createInteraction(loadConfig(), getAppConfig("VITE_INTERACTION_ENABLED") === "true",
  (url, settings) => updates(url, authHeaders, AUTH_STATE_CHANGE_EVENT, settings), currentObservationSession);

export const { executeAndAwait, awaitResult, observeReadModel, resolve: resolveInteraction } = client;

export function retryReadModel(attempt: number, error: unknown) {
  return !unauthorized(error) && attempt < 3;
}

export function useInteractionRefresh(
  provider: string, route: string, refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>,
  options: Omit<InteractionOptions, "provider"> = {}, isFetching = false,
) {
  const extensions = useAppExtensions();
  const { mode, intervalMs, reconcileMs } = resolveInteraction({ ...options, provider });
  const module = extensions.filterBackendModules(backendModules).find(m => m.dataProviderName === provider);
  const url = module && mode !== "MANUAL"
    ? extensions.resolveBackendBaseUrl(module).replace(/\/$/, "") + route : undefined;
  const fetching = useRef(isFetching);
  fetching.current = isFetching;
  const [status, setStatus] = useState<InteractionStatus>("DISABLED");
  useEffect(() => {
    if (!url) { setStatus("DISABLED"); return; }
    let disposed = false;
    const queue = refreshQueue(async () => {
      const result = await refetch({ cancelRefetch: false });
      if (result && typeof result === "object" && "error" in result && result.error) throw result.error;
    }, () => fetching.current);
    const unsubscribe = observeReadModel(url, { mode, intervalMs, reconcileMs })(queue.refresh, {
      onStatus: next => { if (!disposed) setStatus(next); },
    });
    return () => { disposed = true; queue.close(); unsubscribe(); };
  }, [url, refetch, extensions.dataProviderKey, mode, intervalMs, reconcileMs]);
  return status;
}
