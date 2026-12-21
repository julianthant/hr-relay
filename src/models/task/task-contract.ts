import { z } from "zod";
import { ProviderCapabilityIdSchema, ScenarioIdSchema } from "../../rules/identity/ids.js";
import type { TaskId } from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secret-names.js";
import { sealDeclarativeMetadata } from "../validation/contract-boundary.js";
import { WriteSafetyRuntimeSchema } from "./write-safety.js";
import type { CanonicalJsonSchema, WriteSafety } from "./write-safety.js";
import { TaskEffectSchema } from "./contract-vocabulary.js";
import { ContractFieldPathSchema, FreshnessPolicySchema, ProvenancePolicySchema } from "./contract-vocabulary.js";

import { assertCommon, assertRead, assertWriteSafety } from "./task-validation.js";
import { type CommitLaunch, TaskErrorCodeSchema, SubjectBindingSpecSchema, TaskContractResolutionCorpusSchema, RuntimeTaskContractDefinitionSchema } from "./task-definition.js";
export { TaskErrorCodeSchema, SubjectBindingSpecSchema, TaskContractResolutionCorpusSchema, RuntimeTaskContractDefinitionSchema };
export { ContractFieldPathSchema, FreshnessPolicySchema, ProvenancePolicySchema } from "./contract-vocabulary.js";
export { BrowserSystemIdSchema, ProviderCapabilityIdSchema, ServiceSystemIdSchema, TaskIdSchema } from "../../rules/identity/ids.js";
export type { BrowserSystemId, ProviderCapabilityId, ServiceSystemId, TaskId, TaskStoreId } from "../../rules/identity/ids.js";
export { auditContractBoundarySchema } from "../validation/contract-boundary.js";

export { TaskEffectSchema } from "./contract-vocabulary.js";
export type TaskEffect = z.infer<typeof TaskEffectSchema>;
export type TaskErrorCode = z.infer<typeof TaskErrorCodeSchema>;
export type ContractFieldPath = z.infer<typeof ContractFieldPathSchema>;
export type FreshnessPolicy = z.infer<typeof FreshnessPolicySchema>;
export type ProvenancePolicy = z.infer<typeof ProvenancePolicySchema>;
export type SubjectBindingSpec = z.infer<typeof SubjectBindingSpecSchema>;
export type TaskContractResolutionCorpus = z.infer<typeof TaskContractResolutionCorpusSchema>;

type ErrorCodes = readonly [string, ...string[]];
interface TaskContractBase<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Codes extends ErrorCodes,
> {
  readonly id: Id;
  readonly title: string;
  readonly input: Input;
  readonly output: CanonicalJsonSchema<Output>;
  readonly errorCodes: Codes;
  readonly requires?: readonly z.input<typeof SecretNameSchema>[];
  readonly providers?: readonly z.input<typeof ProviderCapabilityIdSchema>[];
  readonly subject: SubjectBindingSpec;
  readonly scenarios: readonly z.input<typeof ScenarioIdSchema>[];
  readonly example: z.input<Output>;
}

export interface ReadTaskContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Codes extends ErrorCodes,
> extends TaskContractBase<Id, Input, Output, Codes> {
  readonly effect: "read";
  readonly freshness: FreshnessPolicy;
  readonly provenance: ProvenancePolicy;
  readonly artifacts?: "content-addressed";
}

export interface PrepareTaskContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Codes extends ErrorCodes,
> extends TaskContractBase<Id, Input, Output, Codes> {
  readonly effect: "prepare";
  readonly checkpoint: "in-memory-only";
}

export interface CommitTaskContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Proof extends z.ZodType,
  Codes extends ErrorCodes,
> extends TaskContractBase<Id, Input, Output, Codes> {
  readonly effect: "commit";
  readonly launch?: CommitLaunch;
  readonly writeSafety: WriteSafety<Input, Output, Proof>;
}

type Sealed<Contract, Output extends z.ZodType> = Omit<Contract, "example"> & {
  readonly example: z.output<Output>;
  readonly __sealed: true;
};
export type SealedReadContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Codes extends ErrorCodes,
> = Sealed<ReadTaskContract<Id, Input, Output, Codes>, Output>;
export type SealedPrepareContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Codes extends ErrorCodes,
> = Sealed<PrepareTaskContract<Id, Input, Output, Codes>, Output>;
export type SealedCommitContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Proof extends z.ZodType,
  Codes extends ErrorCodes,
> = Sealed<CommitTaskContract<Id, Input, Output, Proof, Codes>, Output>;

interface RuntimeTaskContractBase {
  readonly id: TaskId;
  readonly title: string;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly errorCodes: ErrorCodes;
  readonly requires?: readonly z.input<typeof SecretNameSchema>[];
  readonly providers?: readonly z.input<typeof ProviderCapabilityIdSchema>[];
  readonly subject: SubjectBindingSpec;
  readonly scenarios: readonly z.input<typeof ScenarioIdSchema>[];
  readonly example: unknown;
}
interface RuntimeReadTaskContract extends RuntimeTaskContractBase {
  readonly effect: "read";
  readonly freshness: FreshnessPolicy;
  readonly provenance: ProvenancePolicy;
  readonly artifacts?: "content-addressed";
}
interface RuntimePrepareTaskContract extends RuntimeTaskContractBase {
  readonly effect: "prepare";
  readonly checkpoint: "in-memory-only";
}
interface RuntimeCommitTaskContract extends RuntimeTaskContractBase {
  readonly effect: "commit";
  readonly launch?: CommitLaunch;
  readonly writeSafety: z.output<typeof WriteSafetyRuntimeSchema>;
}
export type AnyReadTaskContract = RuntimeReadTaskContract & { readonly __sealed: true };
export type AnyPrepareTaskContract = RuntimePrepareTaskContract & { readonly __sealed: true };
export type AnyCommitTaskContract = RuntimeCommitTaskContract & { readonly __sealed: true };
export type AnyTaskContract = AnyReadTaskContract | AnyPrepareTaskContract | AnyCommitTaskContract;
type RuntimeTaskContract = RuntimeReadTaskContract | RuntimePrepareTaskContract | RuntimeCommitTaskContract;
const FACTORY_SEALED_TASK_CONTRACTS = new WeakSet<object>();
type ReadTaskDefinitionShape = Omit<
  ReadTaskContract<TaskId, z.ZodType, z.ZodType, ErrorCodes>,
  "output" | "example"
> & Readonly<{ output: z.ZodType; example: unknown }>;

export function assertTaskContractReferences(
  contract: RuntimeTaskContract,
  corpusInput: unknown,
): void {
  const corpus = TaskContractResolutionCorpusSchema.parse(corpusInput);
  const scenarioIds = new Set<string>(corpus.scenarioIds);
  for (const scenario of contract.scenarios) {
    if (!scenarioIds.has(scenario)) throw new Error(`${contract.id} references unresolved scenario ${scenario}`);
  }
  if (contract.effect !== "commit") return;
  const references = [
    contract.writeSafety.idempotency.probe,
    ...(contract.writeSafety.completion.kind === "receipt" ? [] : [contract.writeSafety.completion.verify]),
  ];
  const tasks = new Map(corpus.tasks.map((task) => [task.id, task.effect]));
  for (const reference of references) {
    const effect = tasks.get(reference.taskId);
    if (effect === undefined) throw new Error(`${contract.id} references unresolved read task ${reference.taskId}`);
    if (effect !== "read") throw new Error(`${contract.id} reference ${reference.taskId} is not a read contract`);
  }
}

export function assertFactorySealedTaskContract(input: unknown): asserts input is AnyTaskContract {
  if (input === null || typeof input !== "object" || !FACTORY_SEALED_TASK_CONTRACTS.has(input)) {
    throw new Error("defineTask requires the exact contract object returned by defineTaskContract");
  }
}

export function defineTaskContract<
  const Contract extends ReadTaskDefinitionShape,
>(contract: Contract & Readonly<{
  output: CanonicalJsonSchema<Contract["output"]>;
  example: z.input<Contract["output"]>;
}>): Sealed<Contract, Contract["output"]>;
export function defineTaskContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  const Codes extends ErrorCodes,
>(contract: PrepareTaskContract<Id, Input, Output, Codes>): SealedPrepareContract<Id, Input, Output, Codes>;
export function defineTaskContract<
  Id extends TaskId,
  Input extends z.ZodType,
  Output extends z.ZodType,
  Proof extends z.ZodType,
  const Codes extends ErrorCodes,
>(contract: CommitTaskContract<Id, Input, Output, Proof, Codes>): SealedCommitContract<Id, Input, Output, Proof, Codes>;
export function defineTaskContract(contract: RuntimeTaskContract): RuntimeTaskContract & { readonly __sealed: true } {
  RuntimeTaskContractDefinitionSchema.parse(contract);
  assertCommon(contract);
  if (contract.effect === "read") assertRead(contract);
  if (contract.effect === "commit") assertWriteSafety(contract);
  const parsedExample = contract.output.parse(contract.example);
  const sealed = sealDeclarativeMetadata({ ...contract, example: parsedExample, __sealed: true as const });
  FACTORY_SEALED_TASK_CONTRACTS.add(sealed);
  return sealed;
}
