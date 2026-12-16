export const testFile = "tests/backend/example.test.ts";
export const testTitle = "checks the result";
export const exactAssertion = "expect(result).toEqual({ ok: true });";
export const countAssertion = "expect(write).toHaveBeenCalledTimes(1);";

export function caseSource(assertions: readonly string[], declaration = "it", title = testTitle): string {
  return [
    `${declaration}("${title}", () => {`,
    ...assertions.map(line => `  ${line}`),
    "});",
  ].join("\n");
}

const exact = ["toStrictEqual", "toEqual"];

export const matcherSwaps: readonly (readonly [string, string])[] = [
  ...exact.map(matcher => [`${matcher}({ ok: true })`, "toMatchObject({ ok: true })"] as const),
  ...exact.map(matcher => [`${matcher}({ ok: true })`, "toEqual(expect.objectContaining({ ok: true }))"] as const),
  ["toBe(expected)", "toEqual(expected)"],
  ["toHaveBeenCalledTimes(1)", "toHaveBeenCalled()"],
  ["toHaveBeenCalledWith(expected)", "toHaveBeenCalled()"],
  ["toThrow(expected)", "toThrow()"],
];

export const rulingUrl = "https://github.com/example/project/issues/1#issuecomment-2";
