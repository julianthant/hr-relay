export const undoEditScenarios = [
  { name: "undo the tracker change", laterValue: null, expectedValue: "04/23/2031", largestRequest: 4_900, total: 19_400 },
  { name: "refuse undo after a later change", laterValue: "04/25/2031", expectedValue: "04/25/2031", largestRequest: 4_900, total: 19_400 },
] as const;

export const undoVersionScenarios = [
  { name: "remove the named version", kind: "named", changed: false, largestRequest: 4_900, total: 24_500 },
  { name: "keep a named version after a later change", kind: "named", changed: true, largestRequest: 4_900, total: 24_500 },
  { name: "remove the attachment revision and restore the selected named version", kind: "attachment", changed: false, largestRequest: 4_900, total: 19_600 },
  { name: "keep an attachment revision after a later change", kind: "attachment", changed: true, largestRequest: 4_900, total: 19_600 },
  { name: "undo a historical attachment save with a provable previous selection", kind: "historical", provable: true, largestRequest: 4_900, total: 9_800 },
  { name: "keep a historical attachment save with an unproved previous selection", kind: "historical", provable: false, largestRequest: 4_900, total: 9_800 },
] as const;
