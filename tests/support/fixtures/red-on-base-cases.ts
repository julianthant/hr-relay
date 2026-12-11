export const redOnBaseCases = {
  before: `
describe("suite", () => {
  it("unchanged", () => { expect(1).toBe(1); });
  test("changed", () => expect(read()).toBe(1));
  it.each([[2], [3]])("variant %i", value => expect(read()).toBe(value));
  it("deleted case", () => expect(read()).toBe(4));
});
`,
  after: `
describe("suite", () => {
  // This case's assertion stays the same.
  it(
    "unchanged",
    () => {
      expect(1,).toBe(1);
    },
  );
  test("changed", () => expect(read()).toBe(2));
  it.each([[2], [5]])("variant %i", value => expect(read()).toBe(value));
  it("added", () => expect(read()).toBe(6));
});
`,
  newCase: 'it("new file", () => expect(read()).toBe(7));',
  malformed: 'it("unclosed", () => {',
  dynamic: 'it(String(input), () => expect(read()).toBe(7));\nit(`rejects ${problem} output`, () => expect(read()).toBe(8));',
};
