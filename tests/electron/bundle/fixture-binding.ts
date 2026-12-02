// Runs inside the Electron test's private bundle: binds that bundle's own module instance to the workspace its preload fixture proved, or refuses to start.
import { applicationDataWorkspace, useCopySigninFixtureWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";

const workspace: unknown = Reflect.get(globalThis, Symbol.for("relay-electron-fixture-workspace"));
if (typeof workspace !== "string") throw new Error("electron-fixture-workspace-unproved");
useCopySigninFixtureWorkspace(workspace);
if (applicationDataWorkspace() !== workspace) throw new Error("electron-fixture-binding-unproved");
