import { useCallback, useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight, Columns2, Expand, ImageOff, LockKeyhole, Minus, Monitor, Plus, RotateCw } from "lucide-react";
import { Select, Button, Dialog, DialogBody, DialogContent, DialogTrigger, IconButton, SegmentedChoice } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { useAuthenticatedImage } from "../../shared/authenticated-image.js";
import { DASHBOARD_LOGS_REGION_ID } from "../../settings/settings-model.js";
import type { LogScreenshot } from "./log-feed-model.js";
import { captureGeometry, captureKeys, captureKindLabel, captureLoadProblem, captureNames, captureSourceDimensions, FULL_FORM_HINT, type CaptureName } from "./log-screenshots-model.js";
import { canTakeFocus, CaptureNamesContext, CapturePreviewsWithheldContext, CaptureReadsSuspendedContext,
  useCaptureImage, useCaptureViewer, useNearView, type CaptureViewer } from "./log-capture-viewer-model.js";
import "./log-presentation.css";

const FOCUS_HOMES = [':is([aria-label="Run logs"], [aria-label="Run data"])[role="region"]', `#${DASHBOARD_LOGS_REGION_ID}`];

type CaptureImageProps = Readonly<{
  screenshot: LogScreenshot; image: ReturnType<typeof useCaptureImage>; className?: string; style?: CSSProperties; viewer?: boolean;
}>;

function CaptureImage({ screenshot, image, className, style, viewer = false }: CaptureImageProps) {
  const { failure, retry, attempt, fail } = image;
  if (failure) return <div role="alert" className="log-image-error">
    <ImageOff aria-hidden className="size-4 text-ui-muted" /><span>{failure}</span>
    {viewer && <Button size="sm" variant="secondary" onClick={retry}>Retry</Button>}
  </div>;
  if (image.src === undefined) return <div role="status" aria-label="Loading screenshot" className={className} style={{ ...style, aspectRatio: `${screenshot.width} / ${screenshot.height}` }} />;
  const loaded = image.src;
  return <img key={attempt} src={loaded} alt={screenshot.alt} width={screenshot.width} height={screenshot.height} loading={viewer ? "eager" : "lazy"}
    className={className} style={style} onError={() => fail()} onLoad={event => {
      const element = event.currentTarget;
      void captureSourceDimensions(loaded).then(actual => {
        if (!element.isConnected) return;
        const failure = captureLoadProblem(screenshot, actual);
        if (failure) fail(failure);
      }, () => { if (element.isConnected) fail(); });
    }} />;
}
function CaptureThumb({ src }: { src: string }) {
  const suspended = useContext(CaptureReadsSuspendedContext);
  const image = useAuthenticatedImage(src, 0, suspended);
  return image.src === undefined ? <span aria-hidden /> : <img src={image.src} alt="" loading="lazy" />;
}
type CapturePreviewProps = Readonly<{ screenshot: LogScreenshot; name: CaptureName; near: boolean; timed: boolean; submit?: boolean; onChoose: (button: HTMLButtonElement) => void }>;

function CapturePreview({ screenshot, name, onChoose, near, timed, submit = false }: CapturePreviewProps) {
  const withheld = useContext(CapturePreviewsWithheldContext);
  const image = useCaptureImage(screenshot, near, withheld);
  const failed = image.failure !== undefined;
  return <figure className={cn("log-capture", submit && "log-capture--submit")} data-kind={screenshot.kind} data-log-capture-id={screenshot.logId}>
    {!submit && <div className="log-capture-header"><span><Monitor aria-hidden className="size-3.5" />{screenshot.system ?? "Capture"}</span><span>{captureKindLabel(screenshot.kind)}</span></div>}
    <DialogTrigger asChild><button type="button" onClick={event => onChoose(event.currentTarget)} className="log-capture-open" aria-label={`Enlarge screenshot captured at ${name.moment}`}>
      <div className="log-capture-viewport"><CaptureImage screenshot={screenshot} image={image} /></div>
      {!failed && <span className="log-capture-expand"><Expand aria-hidden className="size-3.5" /></span>}
      {screenshot.kind === "form" && !failed && <span className="log-form-hint">{FULL_FORM_HINT}</span>}
    </button></DialogTrigger>
    <figcaption>
      <span className={screenshot.label === "Failed action" ? "text-ui-danger" : undefined}>{screenshot.label ?? screenshot.time}{name.ordinal !== undefined && ` · Capture ${name.ordinal}`}</span>
      {timed && !failed && <time className="tabular-nums text-ui-muted">{screenshot.time}</time>}
      {failed && <Button size="sm" variant="ghost" onClick={image.retry}>Retry</Button>}
    </figcaption>
  </figure>;
}
function ViewerImage({ capture, style }: { capture: LogScreenshot; style: CSSProperties }) {
  const image = useCaptureImage(capture);
  return <CaptureImage screenshot={capture} image={image} viewer className="log-viewer-image" style={style} />;
}
function ImagePane({ capture, name, viewer, pane }: { capture: LogScreenshot; name: CaptureName; viewer: CaptureViewer; pane: CaptureViewer["main"] }) {
  const { mode, zoom, rotation } = viewer;
  const viewport = useRef<HTMLDivElement | null>(null);
  const attachSize = pane.attach;
  const attach = useCallback((node: HTMLDivElement | null) => {
    viewport.current = node;
    return attachSize(node);
  }, [attachSize]);
  const geometry = captureGeometry(capture, pane.size, { mode, zoom, rotation });
  useEffect(() => { viewport.current?.scrollTo({ top: 0, left: 0 }); }, [capture.src, mode]);
  return <div ref={attach} className="log-image-viewport" role="region" aria-label={`${name.title}, screenshot image`} tabIndex={0}>
    <div className="log-image-canvas" style={{ minWidth: geometry.width + 32, minHeight: geometry.height + 32 }}><div className="log-image-stage" style={{ width: geometry.width, height: geometry.height }}>
      <ViewerImage key={`${capture.src}-${capture.width}-${capture.height}`} capture={capture} style={{ width: geometry.imageWidth, height: geometry.imageHeight, transform: `translate(-50%, -50%) rotate(${rotation}deg)` }} />
    </div></div>
  </div>;
}
type CaptureGroup = Readonly<{
  screenshots: readonly LogScreenshot[]; keys: readonly string[]; names: readonly CaptureName[];
  selected: number; choose: (index: number) => void; selectionMissing: boolean;
}>;

const captureSidebar = ({ screenshots, keys, names, selected }: CaptureGroup, onSwitch: (index: number) => void) => <aside className="log-capture-sidebar" aria-label="Capture selection">
  <p>{screenshots.length} {screenshots.length === 1 ? "capture" : "captures"}</p>
  {screenshots.map((item, index) => <button key={keys[index]} type="button" className="log-capture-tab"
    aria-label={names[index].title} aria-pressed={index === selected} onClick={() => onSwitch(index)}>
    <CaptureThumb src={item.src} />
    <strong>{item.system ?? "Capture"}</strong>
    <span>{names[index].detail}</span>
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
const paneTitle = (capture: LogScreenshot, name: CaptureName) => <div className="log-pane-title">{capture.system ?? "Capture"}<span>{name.detail}</span></div>;
function viewerPanes(viewer: CaptureViewer, { screenshots, names, selected }: CaptureGroup) {
  const { capture, compare, main, second } = viewer;
  const partner = screenshots[viewer.other];
  return <div className={cn("log-image-panes", compare && "log-image-panes--compare")}>
    <div className="log-image-pane">{compare && paneTitle(capture, names[selected])}<ImagePane capture={capture} name={names[selected]} viewer={viewer} pane={main} /></div>
    {compare && partner && <div className="log-image-pane">{paneTitle(partner, names[viewer.other])}<ImagePane capture={partner} name={names[viewer.other]} viewer={viewer} pane={second} /></div>}
  </div>;
}
const viewerCaption = (viewer: CaptureViewer, { keys, names, selected, selectionMissing }: CaptureGroup) => <div className="log-viewer-caption">
  <span>{captureKindLabel(viewer.capture.kind)}</span>
  {(selectionMissing || viewer.partnerMissing) && <span role="status">Previous screenshot no longer available</span>}
  {viewer.compare && <label>Compare with<Select aria-label="Comparison capture" value={viewer.other} onChange={event => viewer.setOther(Number(event.target.value))}>
    {names.map((name, index) => index !== selected && <option key={keys[index]} value={index}>{name.title}</option>)}
  </Select></label>}
</div>;
function CaptureWorkspace({ group }: { group: CaptureGroup }) {
  const { screenshots, selected } = group;
  const viewer = useCaptureViewer(group);
  return <div className={cn("log-viewer", screenshots.length === 1 && "log-viewer--single")} onKeyDown={viewer.onKeyDown}>
    {screenshots.length > 1 && captureSidebar(group, viewer.switchCapture)}
    <div className="log-image-workspace">{viewerToolbar(viewer, selected, screenshots.length)}{viewerPanes(viewer, group)}{viewerCaption(viewer, group)}</div>
  </div>;
}
export function LogScreenshots({ screenshots, presentation, deferred = false }: { screenshots: readonly LogScreenshot[]; presentation?: "submit"; deferred?: boolean }) {
  const [selection, setSelection] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const homes = useRef<readonly (HTMLElement | null)[]>([]);
  const [near, watchNear] = useNearView(deferred);
  const runNames = useContext(CaptureNamesContext);
  if (!screenshots.length) return null;
  const keys = captureKeys(screenshots);
  const matched = selection === undefined ? 0 : keys.indexOf(selection);
  const selected = Math.max(matched, 0);
  const names = runNames?.get(screenshots) ?? captureNames([screenshots]).get(screenshots);
  if (names === undefined) throw new Error("log-screenshot-names-missing");
  const choose = (index: number) => setSelection(keys[index]);
  const group = { screenshots, keys, names, selected, choose, selectionMissing: matched === -1 };
  const browsers = screenshots.length > 1 && screenshots.every(item => item.kind === "browser");
  const open = (button: HTMLButtonElement, index: number) => {
    opener.current = button;
    homes.current = FOCUS_HOMES.map(home => button.closest<HTMLElement>(home));
    choose(index);
  };
  return <Dialog>
    <div ref={watchNear} className={cn("log-capture-group", browsers && "log-capture-group--browsers", screenshots.length === 1 && "log-capture-group--single", presentation === "submit" && "log-capture-group--submit")} aria-label="Screenshots">
      {screenshots.map((item, index) => <CapturePreview key={`${keys[index]}-${item.width}-${item.height}`} screenshot={item} name={names[index]}
        near={near} timed={presentation === "submit" || deferred && item.label !== undefined}
        submit={presentation === "submit"} onChoose={button => open(button, index)} />)}
    </div>
    <DialogContent className="log-viewer-dialog font-ui text-ui-primary" size="lg"
      title={names[selected].title}
      description={<span className="sr-only">Captured screenshot viewer</span>}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (canTakeFocus(opener.current)) opener.current.focus();
        else homes.current.find(canTakeFocus)?.focus({ preventScroll: true });
      }}>
      <DialogBody><CaptureWorkspace group={group} /></DialogBody>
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
