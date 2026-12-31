$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class AnswerConsole {
  [StructLayout(LayoutKind.Sequential)]
  struct Coord { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfo {
    public int cb; public IntPtr reserved, desktop, title;
    public int x, y, xSize, ySize, xChars, yChars, fill, flags;
    public short show, reserved2Size; public IntPtr reserved2, stdIn, stdOut, stdErr;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx { public StartupInfo info; public IntPtr attributes; }

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }

  [DllImport("kernel32", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
  [DllImport("kernel32")]
  static extern int CreatePseudoConsole(Coord size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
  [DllImport("kernel32")]
  static extern void ClosePseudoConsole(IntPtr console);
  [DllImport("kernel32", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
  [DllImport("kernel32", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr handle, out int code);
  [DllImport("kernel32", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr handle, int code);

  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

  static string Plain(string text) {
    text = Regex.Replace(text, "\u001b\\][^\u0007\u001b]*(\u0007|\u001b\\\\)", "");
    text = Regex.Replace(text, "\u001b\\[[0-9;]*[CHf]", " ");
    return Regex.Replace(text, "\u001b\\[[0-9;?]*[ -/]*[@-~]", "");
  }

  public static int Run(string command, string[] expects, string[] answers, int quietSeconds, int totalSeconds) {
    SafeFileHandle inputRead, inputWrite, outputRead, outputWrite;
    Check(CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0));
    Check(CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0));
    IntPtr console;
    int result = CreatePseudoConsole(new Coord { X = 400, Y = 50 }, inputRead, outputWrite, 0, out console);
    if (result != 0) Marshal.ThrowExceptionForHR(result);
    inputRead.Dispose();
    outputWrite.Dispose();

    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    StartupInfoEx startup = new StartupInfoEx();
    startup.info.cb = Marshal.SizeOf(typeof(StartupInfoEx));
    startup.info.flags = 0x100;
    startup.attributes = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(startup.attributes, 1, 0, ref size));
    Check(UpdateProcThreadAttribute(startup.attributes, 0, (IntPtr)0x20016, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
    ProcessInfo process;
    Check(CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x80000, IntPtr.Zero, null, ref startup, out process));

    StringBuilder seen = new StringBuilder();
    FileStream output = new FileStream(outputRead, FileAccess.Read);
    FileStream input = new FileStream(inputWrite, FileAccess.Write);
    Thread reader = new Thread(() => {
      byte[] bytes = new byte[4096];
      char[] chars = new char[8192];
      Decoder decoder = Encoding.UTF8.GetDecoder();
      try {
        for (int read; (read = output.Read(bytes, 0, bytes.Length)) > 0; ) {
          int count = decoder.GetChars(bytes, 0, read, chars, 0);
          lock (seen) seen.Append(chars, 0, count);
        }
      } catch (IOException) { }
    });
    reader.IsBackground = true;
    reader.Start();

    int next = 0, from = 0, length = 0, code = 0;
    Stopwatch total = Stopwatch.StartNew(), quiet = Stopwatch.StartNew();
    bool exited = false;
    while (!exited) {
      exited = WaitForSingleObject(process.process, 50) == 0;
      string raw;
      lock (seen) raw = seen.ToString();
      if (raw.Length != length) { length = raw.Length; quiet.Restart(); }
      if (next < expects.Length && Regex.IsMatch(Plain(raw.Substring(from)), expects[next])) {
        byte[] answer = Encoding.UTF8.GetBytes(answers[next++]);
        input.Write(answer, 0, answer.Length);
        input.Flush();
        from = raw.Length;
      }
      if (!exited && (quiet.Elapsed.TotalSeconds > quietSeconds || total.Elapsed.TotalSeconds > totalSeconds)) {
        TerminateProcess(process.process, 97);
        WaitForSingleObject(process.process, 10000);
        Console.WriteLine("answer-console: timed out");
        exited = true;
      }
    }
    GetExitCodeProcess(process.process, out code);
    ClosePseudoConsole(console);
    reader.Join(10000);
    lock (seen) Console.WriteLine(Plain(seen.ToString()));
    if (next < expects.Length) {
      Console.WriteLine("answer-console: never saw " + expects[next]);
      return code == 97 ? 97 : 98;
    }
    return code;
  }
}
'@
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$steps = @(ConvertFrom-Json $env:ANSWER_STEPS | ForEach-Object { $_ })
exit [AnswerConsole]::Run(
  $env:ANSWER_COMMAND,
  [string[]]@($steps | ForEach-Object { $_.expect }),
  [string[]]@($steps | ForEach-Object { $_.send }),
  300, 840)
