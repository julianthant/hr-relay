const frame = (functionName: string, url = "") => ({ functionName, url, lineNumber: 9, columnNumber: 4 });

export const outOfOrderCpuProfile = {
  nodes: [
    { id: 1, callFrame: frame("(root)"), children: [2] },
    { id: 2, callFrame: frame("serve", "file:///checkout/src/backend/serve.ts"), children: [3] },
    { id: 3, callFrame: frame("step", "file:///checkout/src/backend/step.ts") },
  ],
  startTime: 1_000_000, endTime: 1_010_000, samples: [2, 3, 3, 2], timeDeltas: [1000, 4000, -2000, 5000],
};
