import { z } from "zod";
import { AssistantDataPageSchema, AssistantQueueFilterSchema } from "../../../../models/dashboard/assistant.js";
import { AssistantReferenceError, operatorValueSpans } from "../../references.js";
import { setAssistantNavigation } from "../../replies.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantToolContext } from "../plugin.js";
import type { AssistantPluginDeps } from "../registry.js";

const parameters = z.strictObject({ target: z.union([
  z.strictObject({ kind: z.literal("run"), run: referenceSchema("R") }),
  z.strictObject({ kind: z.literal("person"), run: referenceSchema("R") }),
  z.strictObject({ kind: z.literal("queue"), filter: AssistantQueueFilterSchema }),
  z.strictObject({ kind: z.literal("workbook"), name: z.string().min(1).max(160) }),
  z.strictObject({ kind: z.literal("day"), day: z.iso.date() }),
  z.strictObject({ kind: z.literal("page"), page: z.string().min(1).max(40) }),
]) });

const normalize = (value: string) => value.normalize("NFC").toLowerCase();
const refused = () => new AssistantToolRefusal("ASSISTANT_RESPONSE_REFUSED");
type NavigationDeps = Pick<AssistantPluginDeps, "navigationPerson" | "search" | "workbooks">;
function destination({ target }: z.infer<typeof parameters>, context: AssistantToolContext, deps: NavigationDeps): Parameters<typeof setAssistantNavigation>[1] {
  switch (target.kind) {
    case "day": return target;
    case "page": {
      const page = AssistantDataPageSchema.safeParse(target.page);
      if (!page.success) throw refused();
      return { kind: "page", page: page.data };
    }
    case "queue": return { kind: "queue", filter: target.filter, query: { q: "", scope: "all", facets: {} } };
    case "person": {
      const ref = context.references.resolve(target.run, ["R"]);
      if (deps.navigationPerson === undefined) throw refused();
      return deps.navigationPerson(ref.target, ref.version);
    }
    case "run": {
      const ref = context.references.resolve(target.run, ["R"]);
      const hit = deps.search({ q: ref.target, scope: "run", facets: {}, limit: 1 }).results.find(result => result.runId === ref.target);
      if (hit === undefined) throw refused();
      if (ref.version !== undefined && hit.metadata.version !== ref.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
      return { kind: "run", runId: hit.runId, day: hit.partitionDay, section: "logs" };
    }
    case "workbook": {
      const name = normalize(target.name);
      if (!operatorValueSpans(context.operatorText).some(span => normalize(span).includes(name))) throw refused();
      const matches = deps.workbooks().catalog().filter(entry => !entry.state.removed && entry.state.origin.kind !== "unavailable" && normalize(entry.name) === name);
      if (matches.length !== 1) throw refused();
      return { kind: "workbook", libraryId: matches[0].libraryId };
    }
  }
}

export function navigationPlugin(deps: NavigationDeps): AssistantPlugin {
  return { domain: "navigation", tools: [{
    kind: "read", tier: "read", name: "navigate",
    description: "Move the dashboard only when the operator explicitly asks to open or show a destination. Never use it to answer an information question. "
      + "Use a run reference for Logs, a Person Lookup run reference for a person, a Queue filter, the exact workbook name the operator typed, a date, or page spreadsheets, explorer or analytics. Settings is unavailable.",
    parameters, output: z.strictObject({ status: z.literal("ready") }), privacy: [],
    async invoke(value, context) {
      try {
        const target = destination(parameters.parse(value), context, deps);
        context.assertCurrent();
        setAssistantNavigation(context, target);
        return { status: "ready" };
      } catch (error) {
        if (error instanceof AssistantReferenceError) throw refused();
        throw error;
      }
    },
  }] };
}
