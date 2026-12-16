import { useEffect, useState } from "react";
import { Button } from "../../../../../../src/dashboard/ds/ui.js";
import { useToasts } from "../../../../../../src/dashboard/ds/primitives/toast-model.js";
import { SessionsView } from "../../../../../../src/dashboard/surfaces/sessions/sessions-view.js";

export function ToastOverSessions() {
  const { toast } = useToasts();
  useEffect(() => {
    const timer = window.setTimeout(() => { toast({ tone: "success", sticky: true, title: "Workers added" }); }, 0);
    return () => { window.clearTimeout(timer); };
  }, [toast]);
  return <>
    <style>{'[data-slot="toast-viewport"] { top: auto !important; bottom: 24px !important; left: 25% !important; }'}</style>
    <SessionsView data={{ state: "ready", workers: [] }} open onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function ToastBelowTop() {
  const { toast } = useToasts();
  useEffect(() => {
    const timer = window.setTimeout(() => { toast({ tone: "success", sticky: true, title: "Workers added" }); }, 0);
    return () => { window.clearTimeout(timer); };
  }, [toast]);
  return <>
    <style>{'[data-slot="toast-viewport"] { top: 66px !important; }'}</style>
    <SessionsView data={{ state: "ready", workers: [] }} open={false} onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function RaiseToasts() {
  const { toast } = useToasts();
  const [raised, setRaised] = useState(0);
  return <>
    <div><Button onClick={() => { toast({ tone: "success", sticky: true, title: `Result ${String(raised + 1)}` }); setRaised(raised + 1); }}>Raise toast</Button></div>
    <SessionsView data={{ state: "ready", workers: [] }} open onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function LateFailure() {
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => { void fetch("/missing-slow-state").finally(() => { setAnswered(true); }); }, 600);
    return () => { window.clearTimeout(timer); };
  }, []);
  return <section aria-label="Runs">{answered ? <p id="answered">Loaded</p> : <p>Loading</p>}</section>;
}
