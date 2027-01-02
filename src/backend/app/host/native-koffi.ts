export const NATIVE_BRIDGE_VERSION = "3.3.8";
type NativeKoffi = Pick<typeof import("koffi"), "version" | "load" | "decode" | "array" | "address">;
export function isNativeKoffi(value: unknown): value is NativeKoffi {
  return typeof value === "object" && value !== null && Reflect.get(value, "version") === NATIVE_BRIDGE_VERSION
    && ["load", "decode", "array", "address"].every(name => typeof Reflect.get(value, name) === "function");
}
