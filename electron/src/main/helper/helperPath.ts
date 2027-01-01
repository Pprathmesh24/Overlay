// Where the helper is and how to start it.

import { isAbsolute, join, resolve } from "node:path";
import { APP_PID_VARIABLE } from "../../shared/protocol";

export interface HelperLocationInput {
  env: NodeJS.ProcessEnv;
  isPackaged: boolean;
  /** `process.resourcesPath` (inside the .app when packaged). */
  resourcesPath: string;
  /** The `electron/` folder in development (`app.getAppPath()`). */
  appPath: string;
  cwd: string;
}

export const HELPER_NAME = "OverlayHelper";

/**
 * `OVERLAY_HELPER_PATH` wins (relative paths are taken from the working folder). Otherwise the
 * packaged app uses the copy in its Resources folder, and development uses the release build
 * of the Swift target: `<repo>/.build/release/OverlayHelper`.
 */
export function resolveHelperPath(input: HelperLocationInput): string {
  const override = input.env.OVERLAY_HELPER_PATH?.trim();
  if (override) return isAbsolute(override) ? override : resolve(input.cwd, override);
  if (input.isPackaged) return join(input.resourcesPath, HELPER_NAME);
  return join(resolve(input.appPath, ".."), ".build", "release", HELPER_NAME);
}

export interface HelperCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * A JavaScript helper (the fake one) runs under Electron's own Node, so it works without a
 * separate Node install; anything else is executed directly. `appPid` (the main process) goes
 * in `OVERLAY_APP_PID`, so the helper never reads Overlay itself or puts its windows in a
 * screenshot.
 */
export function helperCommand(path: string, execPath: string, env: NodeJS.ProcessEnv, appPid: number): HelperCommand {
  const withPid = { ...env, [APP_PID_VARIABLE]: String(appPid) };
  if (/\.(mjs|cjs|js)$/.test(path)) {
    return { command: execPath, args: [path], env: { ...withPid, ELECTRON_RUN_AS_NODE: "1" } };
  }
  return { command: path, args: [], env: withPid };
}
