import { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { CATALOG_ROWS } from "./catalog-rows.js";

const CatalogSourceReferenceSchema = z.strictObject({
  kind: z.enum(["env", "document", "probe", "code"]),
  name: z.enum(CATALOG_ROWS.flatMap((row) => [...row.currentSource, row.targetSource]).map((source) => source.name)),
});

export const SettingsCatalogKeySchema = z.enum(CATALOG_ROWS.map((row) => row.key));

export const SettingsCatalogRowSchema = z.strictObject({
  key: SettingsCatalogKeySchema,
  schema: z.enum(CATALOG_ROWS.map((row) => row.schema)),
  defaultKind: z.enum(["contract", "runtime-path", "host-derived", "none", "required"]),
  editability: z.enum(["operator", "deployment", "derived", "machine"]),
  sensitivity: z.enum(["ordinary", "protected-identifier", "protected-secret", "derived-host"]),
  restartScope: z.enum(["generation", "next-start", "next-use", "process"]),
  sourceClass: z.enum(["ordinary-settings", "protected-store", "derived-host", "runtime-isolation"]),
  consumers: z.array(z.strictObject({
    module: z.enum(CATALOG_ROWS.flatMap((row) => row.consumers.map((consumer) => consumer.module))),
    purpose: z.enum(CATALOG_ROWS.flatMap((row) => row.consumers.map((consumer) => consumer.purpose))),
  })).min(1),
  currentSource: z.array(CatalogSourceReferenceSchema).min(1),
  targetSource: CatalogSourceReferenceSchema,
}).superRefine((row, context) => {
  const expectedSource = row.sensitivity === "protected-identifier" || row.sensitivity === "protected-secret"
    ? "protected-store"
      : row.sensitivity === "derived-host" ? "derived-host" : undefined;
  if (expectedSource !== undefined && row.sourceClass !== expectedSource) {
    context.addIssue({ code: "custom", path: ["sourceClass"], message: `${row.key}: sensitivity requires ${expectedSource}` });
  }
  const expectedEditability = row.sourceClass === "runtime-isolation"
    ? "deployment" : row.sourceClass === "derived-host" ? "derived" : "operator";
  if (row.editability !== expectedEditability) {
    context.addIssue({ code: "custom", path: ["editability"], message: `${row.key}: source class requires ${expectedEditability}` });
  }
  if (row.sensitivity === "ordinary" && row.sourceClass !== "ordinary-settings" && row.sourceClass !== "runtime-isolation") {
    context.addIssue({ code: "custom", path: ["sourceClass"], message: `${row.key}: ordinary sensitivity requires an ordinary authority` });
  }
});

export const SettingsCatalogSchema = z.array(SettingsCatalogRowSchema).length(80).superRefine((rows, context) => {
  const keys = rows.map((row) => row.key);
  if (new Set(keys).size !== rows.length) {
    context.addIssue({ code: "custom", message: "settings catalog repeats a key" });
  }
});

export const SETTINGS_CATALOG = deepFreeze(SettingsCatalogSchema.parse(CATALOG_ROWS));
export const RETIRED_TEST_TARGET_ENVIRONMENT_KEYS = deepFreeze([
  "HRAUTO_TEST_SUBJECT_SEPARATIONS_KUALI_FINALIZATION_CANARY_DOCUMENT_NUMBER",
  "HRAUTO_TEST_SUBJECT_PERSON_LOOKUP_CANARY_EID",
] as const);
export const RETIRED_ROUTE_ENVIRONMENT_KEYS = deepFreeze([
  "HRAUTO_KUALI_TEST_URL", "HRAUTO_NEW_KRONOS_TEST_URL", "HRAUTO_CRM_TEST_URL",
  "HRAUTO_ONBASE_TEST_URL", "HRAUTO_UCPATH_TEST_URL", "HRAUTO_I9_TEST_URL",
  "HRAUTO_OLD_KRONOS_TEST_URL", "HRAUTO_SERVICENOW_TEST_URL", "HRAUTO_SHAREPOINT_TEST_URL",
] as const);
export const RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS = deepFreeze([
  "TIMEKEEPER_NAME", "HRAUTO_ACTIVITY_PERSON_PSEUDONYM_HMAC_KEY", "HRAUTO_ACTIVITY_PERSON_PSEUDONYM_KEY_GENERATION",
] as const);
export const MIGRATED_SETTINGS_ENVIRONMENT_KEYS = deepFreeze([...new Set([...SETTINGS_CATALOG
  .filter((row) => row.sourceClass === "ordinary-settings" || row.sourceClass === "protected-store")
  .flatMap((row) => row.currentSource.filter((source) => source.kind === "env").map((source) => source.name))
  .flatMap((name) => name.endsWith("_MODELS") ? [name, name.slice(0, -1)] : [name]),
...RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS,
...RETIRED_TEST_TARGET_ENVIRONMENT_KEYS, ...RETIRED_ROUTE_ENVIRONMENT_KEYS])].sort());
export type SettingsCatalogRow = z.infer<typeof SettingsCatalogRowSchema>;
export type SettingsCatalogKey = z.infer<typeof SettingsCatalogKeySchema>;

type OrdinaryKey = Extract<typeof CATALOG_ROWS[number], { sourceClass: "ordinary-settings" }>["key"];
type Head<Path extends string> = Path extends `${infer First}.${string}` ? First : Path;
type Relative<Prefix extends string, Path extends string> = Prefix extends ""
  ? Path : Path extends `${Prefix}.${infer Rest}` ? Rest : never;
type OrdinaryMember<Prefix extends string> = Head<Relative<Prefix, OrdinaryKey>>;

export function ordinarySettingsObject<Prefix extends string, Shape extends z.ZodRawShape>(
  prefix: Prefix,
  schema: z.ZodObject<Shape>,
) {
  type Selected = Pick<Shape, Extract<OrdinaryMember<Prefix>, keyof Shape>>;
  const start = prefix === "" ? "" : `${prefix}.`;
  const fields = [...new Set(SETTINGS_CATALOG
    .filter((row) => row.sourceClass === "ordinary-settings" && row.key.startsWith(start))
    .map((row) => row.key.slice(start.length).split(".")[0]))];
  for (const field of fields) {
    if (field === undefined || !Object.hasOwn(schema.shape, field)) {
      throw new Error(`settings catalog schema reference ${start}${String(field)} is missing`);
    }
  }
  const selected = z.strictObject(Object.fromEntries(fields.map((field) => {
    if (field === undefined) throw new Error(`settings catalog has an empty member in ${prefix}`);
    return [field, schema.shape[field]];
  })));
  const GeneratedSchema = z.custom<z.ZodObject<Selected>>((value) => {
    if (!(value instanceof z.ZodObject)) return false;
    return Object.keys(value.shape).length === fields.length
      && fields.every((field) => field !== undefined && Object.hasOwn(value.shape, field)
        && Reflect.get(value.shape, field) === schema.shape[field]);
  });
  return GeneratedSchema.parse(selected);
}

export function settingsCatalogRow(key: string): SettingsCatalogRow {
  const row = SETTINGS_CATALOG.find((candidate) => candidate.key === key);
  if (row === undefined) throw new Error(`settings catalog has no key ${key}`);
  return row;
}
