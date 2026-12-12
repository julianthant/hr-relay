import { z } from "zod";
import { FingerprintSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { SETTINGS_CATALOG } from "./catalog.js";
import { CONFIG_ROUTE_SCHEMAS, EditableSettingsOverrideSchema, type EditableSettingsOverride } from "./schema.js";

export const SettingsLeafOperationSchema = z.union([
  z.strictObject({ set: z.unknown() }),
  z.strictObject({ clear: z.literal(true) }),
]);

const MutableSettingsObjectSchema = z.record(z.string(), z.unknown());
type MutableSettingsObject = z.infer<typeof MutableSettingsObjectSchema>;

function catalogKeyForPath(path: string): string {
  const parts = path.split(".");
  if (parts[0] === "annualDates" && parts.length === 3 && /^FY\d{4}$/u.test(parts[1] ?? "")) {
    return `annualDates.*.${String(parts[2])}`;
  }
  return path;
}

function isOrdinarySettingsPath(path: string): boolean {
  const key = catalogKeyForPath(path);
  return SETTINGS_CATALOG.some((row) => row.key === key && row.sourceClass === "ordinary-settings");
}

export function isRetiredSettingsPath(path: string): boolean {
  const parts = path.split(".");
  return path === "paths.duoCredential" || path === "paths.browserProfileRoot" || parts.length === 3 && parts[0] === "urls" && parts[2] === "test"
    && Object.hasOwn(CONFIG_ROUTE_SCHEMAS, parts[1] ?? "");
}

export function containsRetiredSettingsPatch(patch: SettingsPatch): boolean {
  return Object.keys(patch).some(isRetiredSettingsPath);
}

function unwrappedSchema(schema: z.core.$ZodType): z.core.$ZodType {
  let current = schema;
  while (current instanceof z.ZodOptional
    || current instanceof z.ZodDefault
    || current instanceof z.ZodReadonly) {
    current = current.unwrap();
  }
  return current;
}

function ordinarySettingsLeafSchema(path: string): z.core.$ZodType | undefined {
  let schema: z.core.$ZodType = EditableSettingsOverrideSchema;
  for (const part of path.split(".")) {
    schema = unwrappedSchema(schema);
    if (schema instanceof z.ZodObject) {
      const next: unknown = Reflect.get(schema.shape, part);
      if (!(next instanceof z.ZodType)) return undefined;
      schema = next;
      continue;
    }
    if (schema instanceof z.ZodRecord) {
      if (!z.safeParse(schema.keyType, part).success) return undefined;
      schema = schema.valueType;
      continue;
    }
    return undefined;
  }
  return unwrappedSchema(schema);
}

function setNestedLeaf(target: MutableSettingsObject, path: string, value: unknown): void {
  const parts = path.split(".");
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    const existing = cursor[part];
    let nested: MutableSettingsObject;
    if (existing === undefined) {
      nested = MutableSettingsObjectSchema.parse({});
    } else {
      const parsed = MutableSettingsObjectSchema.safeParse(existing);
      if (!parsed.success) {
        throw new Error(`settings path ${path} collides with a non-object member`);
      }
      nested = parsed.data;
    }
    cursor[part] = nested;
    cursor = nested;
  }
  const leaf = parts.at(-1);
  if (leaf === undefined) throw new Error("settings path cannot be empty");
  cursor[leaf] = value;
}

function deleteNestedLeaf(target: MutableSettingsObject, path: string): void {
  const parts = path.split(".");
  const parents: Array<{ readonly value: MutableSettingsObject; readonly key: string }> = [];
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    const nested = MutableSettingsObjectSchema.safeParse(next);
    if (!nested.success) return;
    cursor[part] = nested.data;
    parents.push({ value: cursor, key: part });
    cursor = nested.data;
  }
  const leaf = parts.at(-1);
  if (leaf === undefined) return;
  delete cursor[leaf];
  for (const parent of parents.reverse()) {
    const child = parent.value[parent.key];
    if (child !== null && !Array.isArray(child) && typeof child === "object"
      && Object.keys(child).length === 0) {
      delete parent.value[parent.key];
    }
  }
}

export const SettingsPatchSchema = z.record(z.string().min(1), SettingsLeafOperationSchema)
  .refine((patch) => Object.keys(patch).length > 0, "settings patch must contain at least one leaf operation")
  .superRefine((patch, context) => {
    for (const [path, operation] of Object.entries(patch)) {
      if (!isOrdinarySettingsPath(path) && !isRetiredSettingsPath(path)) {
        context.addIssue({ code: "custom", path: [path], message: `settings path ${path} is not an editable ordinary setting` });
        continue;
      }
      if ("set" in operation) {
        const leafSchema = ordinarySettingsLeafSchema(path);
        if (leafSchema === undefined || !z.safeParse(leafSchema, operation.set).success) {
          context.addIssue({ code: "custom", path: [path], message: `settings path ${path} has an invalid value` });
        }
      }
    }
  });

export function deriveRawSettingsPatchFingerprint(patch: unknown): string {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:settings-patch:v2\0${canonicalJsonStringify(patch)}`,
  ));
}

export function deriveSettingsPatchFingerprint(patch: unknown): string {
  return deriveRawSettingsPatchFingerprint(SettingsPatchSchema.parse(patch));
}

export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;
export function mergeSettingsPatch(
  current: EditableSettingsOverride,
  patchInput: SettingsPatch,
): EditableSettingsOverride {
  const patch = SettingsPatchSchema.parse(patchInput);
  if (containsRetiredSettingsPatch(patch)) throw new Error("retired settings cannot be edited");
  const candidate = MutableSettingsObjectSchema.parse(structuredClone(current));
  const existingUrls = MutableSettingsObjectSchema.safeParse(candidate.urls);
  if (existingUrls.success) {
    for (const [system, value] of Object.entries(existingUrls.data)) {
      const endpoints = MutableSettingsObjectSchema.safeParse(value);
      if (endpoints.success) {
        delete endpoints.data.test;
        existingUrls.data[system] = endpoints.data;
      }
    }
    candidate.urls = existingUrls.data;
  }
  for (const [path, operation] of Object.entries(patch)) {
    if ("set" in operation) setNestedLeaf(candidate, path, operation.set);
    else deleteNestedLeaf(candidate, path);
  }
  return EditableSettingsOverrideSchema.parse(candidate);
}
