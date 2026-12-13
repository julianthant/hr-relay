const frame = (functionName: string, scriptId: string, url = "", lineNumber = -1, columnNumber = -1) => ({ functionName, scriptId, url, lineNumber, columnNumber });
const script = "file:///checkout/heap-sampling.mjs";

export const heapProfileReadWhileSampling = {
  head: { id: 1, callFrame: frame("(root)", "0"), selfSize: 0, children: [
    { id: 2, callFrame: frame("", "0"), selfSize: 0, children: [
      { id: 3, callFrame: frame("", "95", "node:internal/modules/run_main", 190, 40), selfSize: 0, children: [
        { id: 4, callFrame: frame("run", "70", "node:internal/modules/esm/module_job", 642, 11), selfSize: 4104, children: [] },
      ] },
      { id: 5, callFrame: frame("", "99", script, 0, 0), selfSize: 4128, children: [
        { id: 9, callFrame: frame("fn", "13", "node:internal/util", 476, 13), selfSize: 0, children: [
          { id: 10, callFrame: frame("Promise", "0"), selfSize: 4160, children: [
            { id: 11, callFrame: frame("", "13", "node:internal/util", 477, 23), selfSize: 0, children: [
              { id: 12, callFrame: frame("post", "101", "node:inspector", 114, 6), selfSize: 7984, children: [] },
            ] },
          ] },
        ] },
        { id: 6, callFrame: frame("buildRows", "99", script, 5, 18), selfSize: 575552, children: [
          { id: 7, callFrame: frame("push", "0"), selfSize: 23568, children: [] },
        ] },
        { id: 125068, callFrame: frame("parseCells", "99", script, 6, 19), selfSize: 201264, children: [] },
      ] },
    ] },
  ] },
  samples: [
    { size: 7984, nodeId: 12, ordinal: 267 }, { size: 4104, nodeId: 4, ordinal: 12 }, { size: 4128, nodeId: 5, ordinal: 31 },
    { size: 4160, nodeId: 10, ordinal: 266 }, { size: 4288, nodeId: 6, ordinal: 58 }, { size: 23568, nodeId: 7, ordinal: 140 },
    { size: 4104, nodeId: 13, ordinal: 32894 },
  ],
};
