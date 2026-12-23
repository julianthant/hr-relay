import type { ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, Copy, Ellipsis, SearchX } from "lucide-react";
import {
  Button, Checkbox, IconButton, Table, TableActions, TableDiffers, TableMark, TableMessage, TableScroll, TableSkeleton, TableStatus, TBody, TD, TH, THead, TR,
} from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { Section } from "./section.js";
import { TABLE_COMPARISON, TABLE_PEOPLE, TABLE_SHEET_COLUMNS, TABLE_SHEET_ROWS, type TablePerson } from "./table-samples.js";

const noop = () => undefined;

function Specimen({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return <div className={cn("flex min-w-0 flex-col gap-2", className)}><h3 className="m-0 text-heading">{title}</h3>{children}</div>;
}

function RowCheck({ label, checked }: { label: string; checked: boolean }) {
  return <Checkbox className="gap-0" checked={checked} onCheckedChange={noop} label={<span className="sr-only">{label}</span>} />;
}

function PersonRow({ person, selected }: { person: TablePerson; selected: boolean }) {
  return <TR interactive selected={selected}>
    <TableMark><RowCheck label={`Select ${person.name}`} checked={selected} /></TableMark>
    <TD cut={person.name} className="w-1/4 font-medium">{person.name}</TD>
    <TD>{person.employeeId}</TD>
    <TD>{person.department}</TD>
    <TD tone={person.onLeave ? "attention" : undefined}>{person.employment}</TD>
    <TD><TableStatus status={person.status}>{person.result}</TableStatus></TD>
    <TD align="right">{person.runs}</TD>
    <TD className="whitespace-nowrap">{person.updated}</TD>
    <TableActions>
      <IconButton size="xs" label={`Copy ${person.name}`} icon={<Copy aria-hidden className={dsIcon.md} />} />
      <IconButton size="xs" label={`More for ${person.name}`} icon={<Ellipsis aria-hidden className={dsIcon.md} />} />
    </TableActions>
  </TR>;
}

function PeopleHead() {
  return <THead><TR>
    <TH className="ds-table-mark"><span><RowCheck label="Select all" checked={false} /></span></TH>
    <TH sort="none" onSort={noop}>Name</TH><TH>Employee ID</TH><TH>Department</TH><TH>Employment</TH><TH>Result</TH>
    <TH align="right" sort="none" onSort={noop}>Runs</TH><TH sort="descending" onSort={noop}>Updated</TH><TH><span className="sr-only">Actions</span></TH>
  </TR></THead>;
}

function PickCard() {
  return <div className="overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel"><Table label="Pick a person" density="tight">
    <THead><TR><TH className="ds-table-mark"><span className="sr-only">Choose</span></TH><TH>Name</TH><TH>Employee ID</TH><TH>Employment</TH></TR></THead>
    <TBody>{TABLE_PEOPLE.slice(0, 4).map((person, index) => <TR key={person.employeeId} interactive selected={index === 1}>
      <TableMark>{index === 1 ? <CircleCheck aria-hidden className="size-3.5 text-ui-info" /> : <Circle aria-hidden className="size-3.5 text-ui-muted" />}</TableMark>
      <TD cut={person.name} className="w-2/5 font-medium">{person.name}</TD><TD>{person.employeeId}</TD>
      <TD tone={person.onLeave ? "attention" : undefined}>{person.employment}</TD>
    </TR>)}</TBody>
  </Table></div>;
}

function Comparison() {
  return <Table label="Request and UCPath" kind="compare" on="page" density="tight">
    <THead><TR><TH><span className="sr-only">Field</span></TH><TH>Request</TH><TH>UCPath</TH></TR></THead>
    <TBody>{TABLE_COMPARISON.map(({ label, request, system }) => <TR key={label}>
      <TH scope="row">{label}</TH><TD data-label="Request">{request}</TD>
      <TD data-label="UCPath" tone={request === system ? undefined : "attention"}>{request === system ? system : <span><TableDiffers />{system || "—"}</span>}</TD>
    </TR>)}</TBody>
  </Table>;
}

function Sheet() {
  return <Table label="New hires" kind="sheet" on="page" density="tight">
    <THead><TR><TH className="ds-table-held">Person</TH>{TABLE_SHEET_COLUMNS.map(name => <TH key={name} align={name === "Hours" ? "right" : "left"}>{name}</TH>)}</TR></THead>
    <TBody>{TABLE_SHEET_ROWS.map(([name, ...values]) => <TR key={name}><TH scope="row" className="ds-table-held font-medium">{name}</TH>
      {values.map((value, column) => <TD key={TABLE_SHEET_COLUMNS[column]} align={column === values.length - 1 ? "right" : "left"}>{value}</TD>)}
    </TR>)}</TBody>
  </Table>;
}

function NarrowList() {
  return <TableScroll region="People, narrow"><Table label="People, narrow" on="page" className="w-max min-w-full">
    <THead><TR><TH className="ds-table-held">Name</TH><TH>Employee ID</TH><TH>Department</TH><TH>Result</TH></TR></THead>
    <TBody>{TABLE_PEOPLE.slice(0, 4).map(person => <TR key={person.employeeId} interactive>
      <TD className="ds-table-held font-medium"><span className="ds-table-cut w-32" title={person.name}>{person.name}</span></TD>
      <TD>{person.employeeId}</TD><TD className="whitespace-nowrap">{person.department}</TD>
      <TD><TableStatus status={person.status}>{person.result}</TableStatus></TD>
    </TR>)}</TBody>
  </Table></TableScroll>;
}

function StateTable({ children }: { children: ReactNode }) {
  return <Table label="People" on="page" layout="fixed"><THead><TR><TH>Name</TH><TH>Employee ID</TH><TH>Result</TH></TR></THead><TBody>{children}</TBody></Table>;
}

export function TablesSection() {
  return <Section id="tables" title="Tables" note="List, compare and sheet.">
    <div data-table-states className="flex flex-col gap-10">
      <Specimen title="List"><Table label="People" on="page"><PeopleHead /><TBody>{TABLE_PEOPLE.map((person, index) => <PersonRow key={person.employeeId} person={person} selected={index === 1} />)}</TBody></Table></Specimen>
      <div className="grid grid-cols-2 gap-x-14 gap-y-10">
        <Specimen title="List in a card, tight"><PickCard /></Specimen>
        <Specimen title="Compare"><Comparison /></Specimen>
        <Specimen title="Sheet"><Sheet /></Specimen>
        <div className="grid grid-cols-2 gap-14"><Specimen title="List, narrow"><NarrowList /></Specimen><Specimen title="Compare, narrow"><Comparison /></Specimen></div>
      </div>
      <div className="grid grid-cols-3 gap-14">
        <Specimen title="Loading"><StateTable><TableSkeleton columns={3} rows={4} /></StateTable></Specimen>
        <Specimen title="Empty"><StateTable><TableMessage columns={3} icon={<SearchX aria-hidden />} title="No people match" /></StateTable></Specimen>
        <Specimen title="Could not load"><StateTable><TableMessage columns={3} icon={<CircleAlert aria-hidden />} title="Couldn’t load people" action={<Button size="sm">Retry</Button>} /></StateTable></Specimen>
      </div>
    </div>
  </Section>;
}
