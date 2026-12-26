param([long]$WindowHandle)
$ErrorActionPreference = 'Stop'
# Windows Hello desktop interop. The child process returns only the verification result.
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -ReferencedAssemblies System.Runtime.WindowsRuntime -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;

public static class RavenConsent {
    [DllImport("combase.dll", PreserveSig=false)]
    static extern void RoGetActivationFactory(IntPtr name, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IVerifier factory);

    // The first three slots after IUnknown are inherited from IInspectable.
    [ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVerifier {
        void GetIids(); void GetRuntimeClassName(); void GetTrustLevel();
        [return: MarshalAs(UnmanagedType.Interface)]
        IOperation RequestVerificationForWindowAsync(IntPtr hwnd, IntPtr message, ref Guid iid);
    }
    [ComImport, Guid("fd596ffd-2318-558f-9dbe-d21df43764a5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IOperation {
        void GetIids(); void GetRuntimeClassName(); void GetTrustLevel();
        void SetCompleted(); void GetCompleted();
        int GetResults();
    }
    [ComImport, Guid("00000036-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IInfo {
        void GetIids(); void GetRuntimeClassName(); void GetTrustLevel();
        uint GetId(); int GetStatus();
    }
    public static int Verify(long hwnd) {
        var name = WindowsRuntimeMarshal.StringToHString("Windows.Security.Credentials.UI.UserConsentVerifier");
        var message = WindowsRuntimeMarshal.StringToHString("Raven - Reset administrator password");
        try {
            IVerifier verifier;
            var iid = typeof(IVerifier).GUID;
            RoGetActivationFactory(name, ref iid, out verifier);
            var opId = typeof(IOperation).GUID;
            var op = verifier.RequestVerificationForWindowAsync(new IntPtr(hwnd), message, ref opId);
            var info = (IInfo)op;
            while (info.GetStatus() == 0) Thread.Sleep(100);
            if (info.GetStatus() != 1) return -1;
            return op.GetResults();
        } finally {
            WindowsRuntimeMarshal.FreeHString(message);
            WindowsRuntimeMarshal.FreeHString(name);
        }
    }
}
"@
if ($WindowHandle -eq 0) { throw 'Missing Raven window' }
[RavenConsent]::Verify($WindowHandle)
