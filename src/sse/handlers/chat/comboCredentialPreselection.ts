/**
 * Combo preflight credential cache for handleAdmittedChat.
 *
 * The availability preflight runs well before a target dispatches, so its credential
 * cache and admission re-check live here: the pinned-session admission wiring must not
 * grow the frozen `chat.ts` handler past its size ratchet.
 */

import { getComboCredentialAvailability } from "../comboCredentialAvailability.ts";
import type { getProviderCredentialsWithQuotaPreflight } from "../../services/auth";

type ComboPreflightCredentials = Awaited<ReturnType<typeof getProviderCredentialsWithQuotaPreflight>>;

/** The combo-target fields that scope one cached preflight selection. */
type ComboCredentialTarget = {
  connectionId?: string | null;
  executionKey?: string | null;
  pinnedSessionAdmission?: boolean;
};

/** Non-OAuth combo preflight credentials are cached only when no affinity binding is pending. */
const canCacheComboCredentials = (creds: object, affinityBindingPending: boolean) =>
  "authType" in creds && creds.authType !== "oauth" && !affinityBindingPending;

function comboCredentialCacheKey(
  modelString: string,
  target?: ComboCredentialTarget
): string {
  return `${target?.executionKey || target?.connectionId || ""}:${modelString}`;
}

type ComboCredentialPreselection = {
  /** Request-scope object for per-request memoization (one GitHub catalog fetch). */
  scope: object;
  /** Pop one preflight selection; `undefined` when this target must select again. */
  take: (modelString: string, target?: ComboCredentialTarget) => object | undefined;
  /** Availability verdict, caching the selection only when it may be reused at dispatch. */
  evaluate: (
    creds: ComboPreflightCredentials,
    modelString: string,
    target: ComboCredentialTarget | undefined,
    recordState: boolean
  ) => ReturnType<typeof getComboCredentialAvailability>;
  /** Release OAuth sessions still cached for targets that never dispatched. */
  releaseAll: () => void;
};

export function createComboCredentialPreselection(args: {
  affinityBindingPending: boolean;
  onPinnedSessionAdmissionBlocked: () => void;
}): ComboCredentialPreselection {
  const cache = new Map<string, object>();
  return {
    scope: cache,
    take(modelString, target) {
      // Even another child combo can have left credentials under the same step key.
      if (target?.pinnedSessionAdmission === true) return undefined;
      const key = comboCredentialCacheKey(modelString, target);
      const credentials = cache.get(key);
      cache.delete(key);
      return credentials;
    },
    evaluate(creds, modelString, target, recordState) {
      if (
        recordState &&
        creds &&
        "pinnedSessionAdmissionBlocked" in creds &&
        creds.pinnedSessionAdmissionBlocked
      )
        args.onPinnedSessionAdmissionBlocked();
      const availability = getComboCredentialAvailability(creds);
      if (availability !== true) return availability;
      // OAuth selection must happen atomically with occupancy reservation in the
      // actual dispatch. Availability preflight may finish well before a combo
      // target runs, so caching OAuth credentials here would reintroduce a race.
      // Affinity must likewise bind at dispatch, and opted-in configured pins
      // re-select because their running counts may have changed since preflight.
      if (
        canCacheComboCredentials(
          creds,
          args.affinityBindingPending || target?.pinnedSessionAdmission === true
        )
      )
        cache.set(comboCredentialCacheKey(modelString, target), creds);
      return true;
    },
    releaseAll() {
      for (const credentials of cache.values()) {
        (credentials as { releaseOAuthSession?: () => void }).releaseOAuthSession?.();
      }
      cache.clear();
    },
  };
}
