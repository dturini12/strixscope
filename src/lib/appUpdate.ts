import { useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Update } from "@tauri-apps/plugin-updater";

import { IN_TAURI } from "./api";
import { IS_LINUX } from "./platform";

/** Self-update state machine: a check only names the new version, and download and install wait for a click. */
export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "installing" | "restart";

export interface AppUpdate {
  phase: UpdatePhase;
  /** The version that was found on the update endpoint. */
  version: string | null;
  error: string | null;
  /** Download the named version, verify its signature, install it and relaunch; once installed, only relaunch. */
  install: (version: string | null) => Promise<void>;
}

/** A stalled request must not block later checks. */
const CHECK_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

/** Re-check the manifest every six hours. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** The updater exists only in builds with the `self-update` feature; also require Tauri's bridge so plain `npm run dev` skips it. */
let supported: Promise<boolean> | null = null;
function updateSupported(): Promise<boolean> {
  supported ??= !(IS_LINUX && IN_TAURI)
    ? Promise.resolve(false)
    : invoke<boolean>("self_update_enabled").catch(() => false);
  return supported;
}

/** Invoke/plugin errors are usually strings, but normalize everything. */
function describeError(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error && e.message) return e.message;
  return String(e);
}

export function useAppUpdate(): AppUpdate {
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pending = useRef<Update | null>(null);
  const busy = useRef(false);
  const installed = useRef(false);

  // One check at a time: a startup check may still be running when the six-hour timer fires.
  async function runCheck() {
    if (busy.current || installed.current) return;
    busy.current = true;
    try {
      if (!(await updateSupported())) return;
      setError(null);
      setPhase("checking");
      const { check } = await import("@tauri-apps/plugin-updater");
      const found = await check({ timeout: CHECK_TIMEOUT_MS });
      const old = pending.current;
      if (old && old !== found) void old.close().catch(() => undefined);
      if (!found) {
        pending.current = null;
        setPhase("idle");
        setVersion(null);
        return;
      }
      pending.current = found;
      setPhase("available");
      setVersion(found.version);
    } catch (e) {
      setError(describeError(e));
      // An update found earlier stays on offer.
      setPhase(pending.current ? "available" : "idle");
      setVersion(pending.current?.version ?? null);
    } finally {
      busy.current = false;
    }
  }

  // Silent check on startup, then every six hours; an effect event reads the latest `runCheck` without re-running.
  const silentCheck = useEffectEvent(() => {
    void runCheck();
  });

  useEffect(() => {
    let id: number | undefined;
    let cancelled = false;
    void updateSupported().then((ok) => {
      if (!ok || cancelled) return;
      silentCheck();
      id = window.setInterval(() => silentCheck(), CHECK_INTERVAL_MS);
    });
    return () => {
      cancelled = true;
      if (id !== undefined) window.clearInterval(id);
    };
  }, []);

  async function install(wanted: string | null) {
    const update = pending.current;
    // A click on a label that a newer check has just replaced does nothing.
    if (busy.current || !update || update.version !== wanted) return;
    busy.current = true;
    setError(null);
    try {
      // The plugin checks the signature; a failed download or a refused install goes back to the offer.
      if (!installed.current) {
        setPhase("downloading");
        await update.download(undefined, { timeout: DOWNLOAD_TIMEOUT_MS });
        setPhase("installing");
        await update.install();
        installed.current = true;
      }
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (e) {
      setPhase(installed.current ? "restart" : "available");
      setError(describeError(e));
    } finally {
      busy.current = false;
    }
  }

  return { phase, version, error, install };
}
