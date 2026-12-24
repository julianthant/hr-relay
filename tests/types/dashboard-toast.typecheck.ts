import type { ComponentProps } from "react";
import type { Notice } from "../../src/dashboard/ds/primitives/primitives-toast.js";
import type { ToastContextValue } from "../../src/dashboard/ds/primitives/toast-model.js";

type ToastInput = Parameters<ToastContextValue["toast"]>[0];

export const oneLine: ToastInput = { tone: "danger", title: "Could not sync Tracker.xlsx", name: "Tracker.xlsx" };

// @ts-expect-error a toast is one line and has no description
export const secondLine: ToastInput = { tone: "danger", title: "Could not sync the file", description: "Try again" };

// @ts-expect-error a notice is one line and has no description
export const secondNoticeLine: ComponentProps<typeof Notice> = { tone: "warning", title: "Reconnecting", description: "Try again" };
