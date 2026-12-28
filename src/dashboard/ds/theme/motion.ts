import { useCallback, useEffect, useLayoutEffect } from "react";
import { usePersonPreferences, type PersonPreferencesPort } from "../../lib/person-preferences.js";

function pointer(event: PointerEvent) {
  document.documentElement.dataset.hubInput = "pointer";
  const control = event.target instanceof Element ? event.target.closest("button,a[href],select,[role=button]") : null;
  if (control instanceof HTMLElement && control === document.activeElement && !control.matches('[aria-busy="true"][aria-disabled="true"]')) control.blur();
}

function keyboard() {
  document.documentElement.dataset.hubInput = "keyboard";
}

let consumers = 0;

function trackInput() {
  consumers++;
  if (consumers === 1) {
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("keydown", keyboard, true);
  }
  return () => {
    consumers--;
    if (consumers !== 0) return;
    document.removeEventListener("pointerdown", pointer, true);
    document.removeEventListener("keydown", keyboard, true);
  };
}

export function useHubMotion(port?: PersonPreferencesPort) {
  const preferences = usePersonPreferences(port);
  const motion = preferences.value.animations ? "on" : "off";
  useEffect(trackInput, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.motion = motion;
    document.documentElement.dataset.hub = "";
  }, [motion]);
  const save = preferences.change;
  const change = useCallback((enabled: boolean) => { void save?.({ "preferences.animations": { set: enabled } }); }, [save]);
  return { enabled: preferences.value.animations, change, problem: preferences.problem };
}
