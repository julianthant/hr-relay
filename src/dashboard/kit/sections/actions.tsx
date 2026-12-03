import { useState } from "react";
import {
  ArrowUpRight,
  Camera,
  ChevronDown,
  ChevronsUp,
  MoreHorizontal,
  Play,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { Button, IconButton, SegmentedChoice, Tooltip } from "../../ds/ui.js";
import { Row, Section } from "./section.js";

/* --------------------------------------------------------------- Actions */

export function ActionsSection() {
  const [loading, setLoading] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [browserMode, setBrowserMode] = useState<"headed" | "headless">("headed");
  return (
    <Section
      id="actions"
      title="Actions"
      note="Soft for most actions, soft bordered for pickers, plain for icons and minor ones, blue to confirm a dialog."
    >
      <Row label="Soft">
        <Button>Change</Button>
        <Button icon={<Upload aria-hidden className="size-3.5" />}>Import</Button>
        <Button variant="muted">Sync now</Button>
      </Row>
      <Row label="Soft bordered">
        <Button variant="outline" className="ds-menu-trigger" iconAfter={<ChevronDown aria-hidden className="size-3.5" />}>This week</Button>
        <Button variant="outline">Export</Button>
      </Row>
      <Row label="Plain">
        <Button variant="ghost" iconAfter={<ArrowUpRight aria-hidden className="size-3.5" />}>Open receipt</Button>
        <IconButton label="More" icon={<MoreHorizontal aria-hidden className="size-3.5" />} />
      </Row>
      <Row label="Two-way switch">
        <SegmentedChoice hideLabel label="Theme" value={theme} options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} onChange={setTheme} />
        <SegmentedChoice hideLabel label="Browser mode" value={browserMode} options={[{ value: "headed", label: "Headed" }, { value: "headless", label: "Headless" }]} onChange={setBrowserMode} />
      </Row>
      <Row label="Blue primary">
        <Button variant="brand" size="toolbar" icon={<Play aria-hidden className="size-3.5" />}>
          Start a run
        </Button>
        <Button variant="primary">Confirm</Button>
      </Row>
      <Row label="Danger">
        <Button variant="danger" icon={<Trash2 aria-hidden className="size-3.5" />}>
          Delete run
        </Button>
        <Button variant="dangerGhost">Remove</Button>
      </Row>
      <Row label="Sizes">
        <Button size="sm">Small</Button>
        <Button size="md">Medium</Button>
        <Button size="lg" variant="primary">
          Large
        </Button>
      </Row>
      <Row label="States">
        <Button disabled>Disabled</Button>
        <Button variant="primary" loading={loading} onClick={() => setLoading((v) => !v)}>
          {loading ? "Submitting" : "Toggle loading"}
        </Button>
        <Button variant="danger" disabled>
          Danger disabled
        </Button>
      </Row>
      <Row label="Icon buttons">
        <Tooltip content="Replays the same input">
          <IconButton label="Retry" icon={<RotateCcw aria-hidden className="size-3.5" />} />
        </Tooltip>
        <IconButton label="Bump to front" variant="outline" icon={<ChevronsUp aria-hidden className="size-3.5" />} />
        <IconButton label="Delete" variant="danger" icon={<Trash2 aria-hidden className="size-3.5" />} />
        <IconButton label="Peek" size="sm" icon={<Camera aria-hidden className="size-3" />} />
        <IconButton label="Working" loading icon={<Camera aria-hidden className="size-3.5" />} />
      </Row>
    </Section>
  );
}
