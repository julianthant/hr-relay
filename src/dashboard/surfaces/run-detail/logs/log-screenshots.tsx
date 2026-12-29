import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { ChevronLeft, ChevronRight, Columns2, Expand, ImageOff, LockKeyhole, Minus, Monitor, Plus, RotateCw } from "lucide-react";
import { Select, Button, Dialog, DialogBody, DialogContent, DialogTrigger, IconButton, SegmentedChoice } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { useAuthenticatedImage, type AuthenticatedImage } from "../../shared/authenticated-image.js";
import { DASHBOARD_LOGS_REGION_ID } from "../../settings/settings-model.js";
import type { LogScreenshot } from "./log-feed-model.js";
import { captureGeometry, captureIdentity, captureKindLabel, captureLoadProblem, captureSourceDimensions, FULL_FORM_HINT } from "./log-screenshots-model.js";
import { useCaptureViewer, useNearView, type CaptureViewer } from "./log-capture-viewer-model.js";
import "./log-presentation.css";

const LOAD_FAILED = "Could not load screenshot";
const FOCUS_HOMES = [':is([aria-label="Run logs"], [aria-label="Run data"])[role="region"]', `#${DASHBOARD_LOGS_REGION_ID}`];

type Preview = { trigger: Ref<HTMLButtonElement>; onChoose: (button: HTMLButtonElement) => void; submit: boolean; near: boolean };

function CaptureImage({ screenshot, className, style, preview }: { screenshot: LogScreenshot; className?: string; style?: CSSProperties; preview?: Preview }) {
  const [problem, setProblem] = useState<{ image: AuthenticatedImage; reason: string }>();
  const [attempt, setAttempt] = useState(0);
  const image = useAuthenticatedImage(preview?.near === false ? undefined : screenshot.src, attempt);
  const failure = problem?.image === image ? problem.reason : image.failed ? LOAD_FAILED : undefined;
  const retry = () => {
    setProblem(undefined);
    setAttempt(value => value + 1);
  };
  const loaded = image.src;
  let content: ReactNode;
  if (failure) content = <div role="alert" className="log-image-error">
    <ImageOff aria-hidden className="size-4 text-ui-muted" /><span>{failure}</span>
    {!preview && <Button size="sm" variant="secondary" onClick={retry}>Retry</Button>}
  </div>;
  else if (loaded === undefined) content = <div role="status" aria-label="Loading screenshot" className={className} style={{ ...style, aspectRatio: `${screenshot.width} / ${screenshot.height}` }} />;
  else content = <img key={attempt} src={loaded} alt={screenshot.alt} width={screenshot.width} height={screenshot.height} loading={preview ? "lazy" : "eager"}
    className={className} style={style} onError={() => setProblem({ image, reason: LOAD_FAILED })} onLoad={event => {
      const element = event.currentTarget;
      void captureSourceDimensions(loaded).then(actual => {
        if (!element.isConnected) return;
        const reason = captureLoadProblem(screenshot, actual);
        if (reason) setProblem({ image, reason });
      }, () => { if (element.isConnected) setProblem({ image, reason: LOAD_FAILED }); });
    }} />;
  return preview ? <CapturePreview {...preview} screenshot={screenshot} retry={failure ? retry : undefined}>{content}</CapturePreview> : content;
}
function CaptureThumb({ src }: { src: string }) {
  const image = useAuthenticatedImage(src);
  return image.src === undefined ? <span aria-hidden /> : <img src={image.src} alt="" loading="lazy" />;
}
function CapturePreview({ screenshot, trigger, onChoose, submit, retry, children }: Omit<Preview, "near"> & { screenshot: LogScreenshot; retry: (() => void) | undefined; children: ReactNode }) {
  return <figure className={cn("log-capture", submit && "log-capture--submit")} data-kind={screenshot.kind} data-log-capture-id={screenshot.logId}>
    {!submit && <div className="log-capture-header"><span><Monitor aria-hidden className="size-3.5" />{screenshot.system ?? "Capture"}</span><span>{captureKindLabel(screenshot.kind)}</span></div>}
    <DialogTrigger asChild><button ref={trigger} type="button" onClick={event => onChoose(event.currentTarget)} className="log-capture-open" aria-label={`Enlarge screenshot captured at ${screenshot.time}`}>
      <div className="log-capture-viewport">{children}</div>
      {!retry && <span className="log-capture-expand"><Expand aria-hidden className="size-3.5" /></span>}
      {screenshot.kind === "form" && !retry && <span className="log-form-hint">{FULL_FORM_HINT}</span>}
    </button></DialogTrigger>
    <figcaption>
      <span className={screenshot.label === "Failed action" ? "text-ui-danger" : undefined}>{screenshot.label ?? screenshot.time}</span>
      {submit && !retry && <time className="tabular-nums text-ui-muted">{screenshot.time}</time>}
      {retry && <Button size="sm" variant="ghost" onClick={retry}>Retry</Button>}
    </figcaption>
  </figure>;
}
function ImagePane({ capture, viewer, pane }: { capture: LogScreenshot; viewer: CaptureViewer; pane: CaptureViewer["main"] }) {
  const { mode, zoom, rotation } = viewer;
  const viewport = useRef<HTMLDivElement | null>(null);
  const attachSize = pane.attach;
  const attach = useCallback((node: HTMLDivElement | null) => {
    viewport.current = node;
    return attachSize(node);
  }, [attachSize]);
  const geometry = captureGeometry(capture, pane.size, { mode, zoom, rotation });
  useEffect(() => { viewport.current?.scrollTo({ top: 0, left: 0 }); }, [capture.src, mode]);
  return <div ref={attach} className="log-image-viewport" role="region" aria-label={`${capture.system ?? "Capture"} screenshot image`} tabIndex={0}>
    <div className="log-image-canvas" style={{ minWidth: geometry.width + 32, minHeight: geometry.height + 32 }}><div className="log-image-stage" style={{ width: geometry.width, height: geometry.height }}>
      <CaptureImage key={`${capture.src}-${capture.width}-${capture.height}`} screenshot={capture} className="log-viewer-image" style={{ width: geometry.imageWidth, height: geometry.imageHeight, transform: `translate(-50%, -50%) rotate(${rotation}deg)` }} />
    </div></div>
  </div>;
}
function captureKeys(screenshots: readonly LogScreenshot[]) {
  const counts = new Map<string, number>();
  return screenshots.map(screenshot => {
    const identity = captureIdentity(screenshot), occurrence = counts.get(identity) ?? 0;
    counts.set(identity, occurrence + 1);
    return `${identity}-${occurrence}`;
  });
}
const captureSidebar = (screenshots: readonly LogScreenshot[], keys: readonly string[], selected: number, onSwitch: (index: number) => void) => <aside className="log-capture-sidebar" aria-label="Capture selection">
  <p>{screenshots.length} {screenshots.length === 1 ? "capture" : "captures"}</p>
  {screenshots.map((item, index) => <button key={keys[index]} type="button" className="log-capture-tab"
    aria-pressed={index === selected} onClick={() => onSwitch(index)}>
    <CaptureThumb src={item.src} />
    <strong>{item.system ?? "Capture"}</strong>
    <span>{item.label ?? captureKindLabel(item.kind)}</span>
  </button>)}
</aside>;
function viewerToolbar(viewer: CaptureViewer, selected: number, count: number) {
  const shown = viewer.zoom ?? viewer.scale;
  return <div className="log-viewer-toolbar">
    <SegmentedChoice label="Image size" hideLabel value={viewer.zoom === undefined ? viewer.mode : "width"} onChange={viewer.reset}
      options={[{ value: "width", label: "Fit width" }, { value: "whole", label: "Whole image" }, { value: "actual", label: "100%" }]} />
    <IconButton size="md" label="Zoom out" icon={<Minus aria-hidden className="size-4" />} onClick={() => viewer.zoomBy(-1)} disabled={shown <= .1} />
    <span className="log-zoom" role="status">{Math.round(shown * 100)}%</span>
    <IconButton size="md" label="Zoom in" icon={<Plus aria-hidden className="size-4" />} onClick={() => viewer.zoomBy(1)} disabled={shown >= 4} />
    <IconButton size="md" label="Rotate image" icon={<RotateCw aria-hidden className="size-4" />} onClick={viewer.rotate} />
    {count > 1 && <IconButton size="md" label="Compare captures" icon={<Columns2 aria-hidden className="size-4" />}
      aria-pressed={viewer.compare} onClick={viewer.toggleCompare} />}
    <span className="log-dimensions">{viewer.capture.width} × {viewer.capture.height}</span>
    <IconButton size="md" label="Previous screenshot" icon={<ChevronLeft aria-hidden className="size-4" />}
      disabled={selected === 0} onClick={() => viewer.switchCapture(selected - 1)} />
    <span className="text-caption tabular-nums">{selected + 1} / {count}</span>
    <IconButton size="md" label="Next screenshot" icon={<ChevronRight aria-hidden className="size-4" />}
      disabled={selected === count - 1} onClick={() => viewer.switchCapture(selected + 1)} />
  </div>;
}
const paneTitle = (capture: LogScreenshot) => <div className="log-pane-title">{capture.system ?? "Capture"}<span>{capture.label}</span></div>;
function viewerPanes(viewer: CaptureViewer, screenshots: readonly LogScreenshot[]) {
  const { capture, compare, main, second } = viewer;
  const partner = screenshots[viewer.other];
  return <div className={cn("log-image-panes", compare && "log-image-panes--compare")}>
    <div className="log-image-pane">{compare && paneTitle(capture)}<ImagePane capture={capture} viewer={viewer} pane={main} /></div>
    {compare && partner && <div className="log-image-pane">{paneTitle(partner)}<ImagePane capture={partner} viewer={viewer} pane={second} /></div>}
  </div>;
}
const viewerCaption = (viewer: CaptureViewer, screenshots: readonly LogScreenshot[], selected: number) => <div className="log-viewer-caption">
  <span>{captureKindLabel(viewer.capture.kind)}</span>
  {viewer.compare && <label>Compare with<Select aria-label="Comparison capture" value={viewer.other} onChange={event => viewer.setOther(Number(event.target.value))}>
    {screenshots.map((item, index) => index !== selected && <option key={index} value={index}>{item.system ?? "Capture"} · {item.label ?? index + 1}</option>)}
  </Select></label>}
</div>;
function CaptureWorkspace({ screenshots, keys, selected, choose }: { screenshots: readonly LogScreenshot[]; keys: readonly string[]; selected: number; choose: (index: number) => void }) {
  const state = useCaptureViewer({ screenshots, selected, choose });
  const viewer = screenshots.length === 1 ? { ...state, compare: false } : state;
  if (screenshots.length > 1 && (viewer.other === selected || !screenshots[viewer.other])) {
    viewer.setOther(selected === 0 ? 1 : 0);
  }
  return <div className={cn("log-viewer", screenshots.length === 1 && "log-viewer--single")} onKeyDown={viewer.onKeyDown}>
    {screenshots.length > 1 && captureSidebar(screenshots, keys, selected, viewer.switchCapture)}
    <div className="log-image-workspace">{viewerToolbar(viewer, selected, screenshots.length)}{viewerPanes(viewer, screenshots)}{viewerCaption(viewer, screenshots, selected)}</div>
  </div>;
}
export function LogScreenshots({ screenshots, presentation, deferred = false }: { screenshots: readonly LogScreenshot[]; presentation?: "submit"; deferred?: boolean }) {
  const [selection, setSelection] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const selectedTrigger = useRef<HTMLButtonElement>(null);
  const homes = useRef<readonly (HTMLElement | null)[]>([]);
  const [near, watchNear] = useNearView(deferred);
  const keys = captureKeys(screenshots);
  const choose = (index: number) => setSelection(keys[index]);
  const selected = selection === undefined ? 0 : Math.max(0, keys.indexOf(selection));
  if (selection !== undefined && selection !== keys[selected]) choose(selected);
  if (!screenshots.length) return null;
  const capture = screenshots[selected];
  if (!capture) throw new Error("log-screenshot-selection-missing");
  const browsers = screenshots.length > 1 && screenshots.every(item => item.kind === "browser");
  const open = (button: HTMLButtonElement, index: number) => {
    opener.current = button;
    homes.current = FOCUS_HOMES.map(home => button.closest<HTMLElement>(home));
    choose(index);
  };
  return <Dialog>
    <div ref={watchNear} className={cn("log-capture-group", browsers && "log-capture-group--browsers", screenshots.length === 1 && "log-capture-group--single", presentation === "submit" && "log-capture-group--submit")} aria-label="Screenshots">
      {screenshots.map((item, index) => <CaptureImage key={`${keys[index]}-${item.width}-${item.height}`} screenshot={item}
        preview={{ near, submit: presentation === "submit", trigger: index === selected ? selectedTrigger : null, onChoose: button => open(button, index) }} />)}
    </div>
    <DialogContent className="log-viewer-dialog font-ui text-ui-primary" size="lg"
      title={`${capture.system ?? "Capture"} · ${capture.label ?? captureKindLabel(capture.kind)}`}
      description={<span className="sr-only">Captured screenshot viewer</span>}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (document.activeElement !== document.body) return;
        const target = opener.current?.isConnected ? opener.current : selectedTrigger.current;
        if (target?.isConnected) target.focus();
        else homes.current.find(home => home?.isConnected)?.focus({ preventScroll: true });
      }}>
      <DialogBody><CaptureWorkspace screenshots={screenshots} keys={keys} selected={selected} choose={choose} /></DialogBody>
    </DialogContent>
  </Dialog>;
}

export function RequiredCaptureStatus({ state, position }: { state: "required" | "pre-submit-failed" | "post-submit-unknown" | "post-submit-proved"; position?: "Before submit" | "After submit" }) {
  if (state === "required") return <div className="required-capture-row"><div><span className="font-medium">Screenshots</span><p className="text-caption text-ui-muted">Required by this workflow.</p></div><span className="flex items-center gap-2 text-caption"><LockKeyhole aria-hidden className="size-3.5 text-ui-muted" />Always on</span></div>;
  return <figure className="log-capture log-capture--submit log-capture--unavailable" role="status">
    <div className="log-capture-missing"><ImageOff aria-hidden className="size-5" /><span>Not captured</span></div>
    <figcaption>
      <span>{position ?? (state === "pre-submit-failed" ? "Before submit" : "After submit")}</span>
      <span>{state === "pre-submit-failed" ? "Submit not clicked" : state === "post-submit-unknown" ? "Write outcome unknown" : "Browser closed first"}</span>
    </figcaption>
    <span className="sr-only">
      {state === "pre-submit-failed" ? "Stopped before submit. No submit was clicked."
        : state === "post-submit-unknown" ? "The write outcome is unknown; check UCPath without submitting again." : "The write is confirmed. Do not submit again."}
    </span>
  </figure>;
}
