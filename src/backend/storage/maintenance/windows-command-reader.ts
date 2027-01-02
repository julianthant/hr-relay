export const commandReader = String.raw`
using System;
using System.Runtime.InteropServices;
public static class CommandReader {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint GetProcessId(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr handle, int kind, IntPtr buffer, int size, out int returned);
    public static string Failure;
    public static bool Exited;
    static string Fail(string call, int status) {
        Failure = call + ":" + status;
        return null;
    }
    static bool SameProcess(IntPtr handle, uint id, long expected, out long created) {
        long exited, kernel, user;
        uint code;
        created = 0;
        Exited = false;
        uint observed = GetProcessId(handle);
        if (observed == 0) Fail("GetProcessId", Marshal.GetLastWin32Error());
        else if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) Fail("GetProcessTimes", Marshal.GetLastWin32Error());
        else if (observed != id || expected <= 0 || created / 10 != expected / 10) Fail("ProcessIdentity", -1);
        else if (!GetExitCodeProcess(handle, out code)) Fail("GetExitCodeProcess", Marshal.GetLastWin32Error());
        else {
            uint wait = WaitForSingleObject(handle, 0);
            if (wait == 258 && code != 259) {
                Fail("ProcessExiting", 258);
                return false;
            }
            if (wait != 0 && wait != 258) {
                Fail("WaitForSingleObject", -1);
                return false;
            }
            Exited = wait == 0;
            return !Exited;
        }
        return false;
    }
    public static string Read(uint id, long expected) {
        Failure = null;
        Exited = false;
        IntPtr handle = OpenProcess(0x101000, false, id);
        if (handle == IntPtr.Zero) return Fail("OpenProcess", Marshal.GetLastWin32Error());
        try {
            long before, after;
            if (!SameProcess(handle, id, expected, out before)) return null;
            const int capacity = 65536 + 16;
            IntPtr data = Marshal.AllocHGlobal(capacity);
            try {
                int returned;
                int status = NtQueryInformationProcess(handle, 60, data, capacity, out returned);
                if (!SameProcess(handle, id, expected, out after)) return null;
                if (before != after) return Fail("ProcessIdentity", -2);
                if (status != 0) return Fail("NtQueryInformationProcess", status);
                int header = 2 * IntPtr.Size;
                if (returned < header || returned > capacity) return Fail("ReturnLength", -1);
                int length = (ushort)Marshal.ReadInt16(data);
                int maximum = (ushort)Marshal.ReadInt16(data, 2);
                IntPtr text = Marshal.ReadIntPtr(data, IntPtr.Size);
                if (length == 0 || length % 2 != 0 || length > maximum || maximum > returned - header ||
                    text != IntPtr.Add(data, header)) return Fail("CommandBuffer", -1);
                return Marshal.PtrToStringUni(text, length / 2);
            } finally {
                Marshal.FreeHGlobal(data);
            }
        } finally {
            if (!CloseHandle(handle)) Fail("CloseHandle", Marshal.GetLastWin32Error());
        }
    }
    public static int Stage = 41;
    public static string Protected;
    public static bool Vanished;
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessInformation(IntPtr process, int kind, out uint value, uint size);
    [DllImport("wtsapi32.dll", ExactSpelling=true)]
    static extern bool WTSEnumerateProcessesW(IntPtr server, int reserved, int version, out IntPtr entries, out int count);
    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr entries);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern UIntPtr VirtualQueryEx(IntPtr process, IntPtr address, out Page page, UIntPtr size);
    [DllImport("kernel32.dll")]
    static extern void GetSystemInfo(out SystemInfo info);
    [StructLayout(LayoutKind.Explicit, Size=48)]
    struct SystemInfo { [FieldOffset(16)] public IntPtr Maximum; }
    [DllImport("api-ms-win-core-memory-l1-1-4.dll", SetLastError=true)]
    static extern bool QueryVirtualMemoryInformation(IntPtr process, IntPtr address, int kind, out Region region, UIntPtr size, out UIntPtr returned);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int K32GetMappedFileNameW(IntPtr process, IntPtr address, [Out] char[] name, int capacity);
    [StructLayout(LayoutKind.Sequential)]
    struct Page {
        public IntPtr Address, Allocation;
        public uint Protection;
        public UIntPtr Size;
        public uint State, Access, Type;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Region {
        public IntPtr Allocation;
        public uint Protection, Flags;
        public UIntPtr Size, Commit;
    }
    static readonly System.Collections.Generic.Dictionary<uint, string> Images = new System.Collections.Generic.Dictionary<uint, string>();
    public static uint[] Owners(string user) {
        Stage = 41;
        Images.Clear();
        IntPtr entries;
        int count;
        if (IntPtr.Size != 8 || !WTSEnumerateProcessesW(IntPtr.Zero, 0, 1, out entries, out count)) throw new InvalidOperationException();
        try {
            var owners = new System.Collections.Generic.List<uint>();
            for (int i = 0; i < count; i++) {
                IntPtr entry = IntPtr.Add(entries, checked(i * 24));
                uint id = unchecked((uint)Marshal.ReadInt32(entry, 4));
                if (id <= 4) continue;
                IntPtr sid = Marshal.ReadIntPtr(entry, 16);
                Stage = 46;
                if (sid == IntPtr.Zero) throw new InvalidOperationException();
                if (new System.Security.Principal.SecurityIdentifier(sid).Value != user) continue;
                owners.Add(id);
                string image = Marshal.PtrToStringUni(Marshal.ReadIntPtr(entry, 8));
                if (image != null && System.Text.RegularExpressions.Regex.IsMatch(image, @"\A[A-Za-z0-9_.-]{1,128}\.[eE][xX][eE]\z")) Images[id] = image;
            }
            owners.Sort();
            return owners.ToArray();
        } finally {
            WTSFreeMemory(entries);
        }
    }
    static bool FileView(IntPtr handle, Page page, string root, char[] name) {
        Region region;
        UIntPtr returned;
        UIntPtr size = new UIntPtr(32);
        Stage = 47;
        if (!QueryVirtualMemoryInformation(handle, page.Address, 0, out region, size, out returned) ||
            returned != size || region.Allocation != page.Allocation) throw new InvalidOperationException();
        if ((region.Flags & 6) == 0) {
            if ((region.Flags & 8) == 0 || page.Type != 0x40000) throw new InvalidOperationException();
            return false;
        }
        Stage = 48;
        int length = K32GetMappedFileNameW(handle, page.Address, name, name.Length);
        if (length <= 0 || length >= name.Length || name[length] != 0 || Array.IndexOf(name, (char)0, 0, length) >= 0) throw new InvalidOperationException();
        return new string(name, 0, length).StartsWith(root, StringComparison.OrdinalIgnoreCase);
    }
    static bool Scan(IntPtr handle, string root) {
        var name = new char[32768];
        SystemInfo info;
        GetSystemInfo(out info);
        long maximum = info.Maximum.ToInt64();
        if (maximum < 0x7fff0000) throw new InvalidOperationException();
        IntPtr previous = new IntPtr(-1);
        long address = 0;
        UIntPtr size = new UIntPtr(48);
        while (address <= maximum) {
            Page page;
            Stage = 49;
            UIntPtr read = VirtualQueryEx(handle, new IntPtr(address), out page, size);
            if (read != size || page.Address.ToInt64() != address || page.Size == UIntPtr.Zero) throw new InvalidOperationException();
            if (page.Type == 0x40000 || page.Type == 0x1000000) {
                if (page.Allocation != previous && FileView(handle, page, root, name)) return true;
                previous = page.Allocation;
            } else if (page.State != 0x10000 && page.Type != 0x20000) throw new InvalidOperationException();
            address = checked(address + (long)page.Size.ToUInt64());
        }
        return false;
    }
    static InvalidOperationException Refusal(int stage) {
        Stage = stage;
        return new InvalidOperationException();
    }
    static int IdentityStage(int first) {
        if (Failure.StartsWith("GetProcessId:", StringComparison.Ordinal)) return first;
        if (Failure.StartsWith("GetProcessTimes:", StringComparison.Ordinal)) return first + 1;
        if (Failure.StartsWith("ProcessIdentity:", StringComparison.Ordinal)) return first + 2;
        if (Failure.StartsWith("GetExitCodeProcess:", StringComparison.Ordinal)) return first + 3;
        return 50;
    }
    public static bool Mapped(uint[] owners, System.Collections.Generic.Dictionary<uint, long> starts, string root) {
        Stage = 50;
        Failure = null;
        Protected = "";
        Vanished = false;
        var handles = new IntPtr[owners.Length];
        var errors = new int[owners.Length];
        try {
            for (int i = 0; i < owners.Length; i++) {
                uint id = owners[i];
                if (!starts.ContainsKey(id)) throw Refusal(60);
                if (starts[id] == 0) throw Refusal(61);
                handles[i] = OpenProcess(0x100400, false, id);
                if (handles[i] != IntPtr.Zero) continue;
                errors[i] = Marshal.GetLastWin32Error();
                handles[i] = OpenProcess(0x101000, false, id);
                if (handles[i] == IntPtr.Zero) {
                    Vanished = errors[i] == 87 && Marshal.GetLastWin32Error() == 87;
                    throw Refusal(62);
                }
                if (errors[i] == 0) throw Refusal(67);
            }
            for (int i = 0; i < owners.Length; i++) {
                uint id = owners[i];
                if (Inspect(handles[i], errors[i], id, starts[id], root)) return true;
            }
            return false;
        } finally {
            bool closed = true;
            foreach (IntPtr handle in handles) if (handle != IntPtr.Zero && !CloseHandle(handle)) closed = false;
            if (!closed) throw Refusal(53);
        }
    }
    static bool Inspect(IntPtr handle, int error, uint id, long expected, string root) {
        if (error != 0) {
            long created, after;
            if (!SameProcess(handle, id, expected, out created)) {
                if (Exited) return false;
                throw Refusal(IdentityStage(63));
            }
            uint level;
            if (error != 5) throw Refusal(67);
            if (!GetProcessInformation(handle, 7, out level, 4)) throw Refusal(68);
            if (level > 4 && level != 8) throw Refusal(69);
            if (!SameProcess(handle, id, expected, out after)) throw Refusal(Exited ? 74 : IdentityStage(70));
            if (created != after) throw Refusal(75);
            string image;
            Protected += "|" + id + ":" + created + ":" + level + ":" + (Images.TryGetValue(id, out image) ? image : "unavailable");
            return false;
        }
        Stage = 51;
        long start, end;
        if (!SameProcess(handle, id, expected, out start)) {
            if (Exited) return false;
            throw new InvalidOperationException();
        }
        bool mapped = Scan(handle, root);
        Stage = 52;
        if ((!SameProcess(handle, id, expected, out end) && !Exited) || start != end) throw new InvalidOperationException();
        return mapped;
    }
}
`;
