export function windowsJobObject(kernel: ReturnType<typeof import("koffi").load>) {
  const create = kernel.func("void * __stdcall CreateJobObjectW(void *, str16)");
  const configure = kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)");
  const assign = kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const contains = kernel.func("int __stdcall IsProcessInJob(void *, void *, void *)");
  return {
    create() {
      const handle: unknown = create(null, null);
      if (!handle) throw new Error("worker-job-create-failed");
      return handle;
    },
    limit(handle: unknown) {
      const limits = Buffer.alloc(144);
      const killOnJobClose = 0x2000;
      limits.writeUInt32LE(killOnJobClose, 16);
      if (!configure(handle, 9, limits, limits.length)) throw new Error("worker-job-limit-failed");
    },
    assign(handle: unknown, child: unknown) {
      if (!assign(handle, child)) throw new Error("job-child-assignment-failed");
      const inside = Buffer.alloc(4);
      if (!contains(child, handle, inside)) throw new Error("job-membership-unproved");
      if (!inside.readUInt32LE()) throw new Error("job-child-assignment-failed");
    },
  };
}
