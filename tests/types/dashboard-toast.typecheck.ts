import type { ComponentProps } from "react";
import type { Notice } from "../../src/dashboard/ds/primitives/primitives-toast.js";
import type { ToastContextValue } from "../../src/dashboard/ds/primitives/toast-model.js";

declare const toast: ToastContextValue["toast"];
declare const notice: (props: ComponentProps<typeof Notice>) => void;

toast({ tone: "danger", title: "Could not sync Tracker.xlsx", name: "Tracker.xlsx" });

// @ts-expect-error a toast is one line and has no description
toast({ tone: "danger", title: "Could not sync the file", description: "Try again" });

const described: { title: string; description?: string } = { title: "Saved settings" };
// @ts-expect-error a spread cannot carry a description into a toast
toast({ tone: "success", ...described });

// @ts-expect-error a notice is one line and has no description
notice({ tone: "warning", title: "Reconnecting", description: "Try again" });
