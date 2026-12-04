export const undoEditScenarios = [
  { name: "undo the tracker change", laterValue: null, expectedValue: "04/23/2031", largestRequest: 4_900, total: 19_400 },
  { name: "refuse undo after a later change", laterValue: "04/25/2031", expectedValue: "04/25/2031", largestRequest: 4_900, total: 19_400 },
] as const;

export const undoWorkbookScenarios = [
  { name: "restore the spreadsheet contents after an attachment replaces them", kind: "attachment", changed: false, largestRequest: 4_900, total: 19_600 },
  { name: "refuse to restore spreadsheet contents after a later edit", kind: "attachment", changed: true, largestRequest: 4_900, total: 19_600 },
  { name: "refuse undo of an older attachment save without retained prior content", kind: "historical", largestRequest: 4_900, total: 9_800 },
] as const;
