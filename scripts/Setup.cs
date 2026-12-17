using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Diagnostics;

[assembly: AssemblyTitle("BiMo Windows Setup")]
[assembly: AssemblyVersion("__VERSION__.0")]
class Setup {
    const string Expected = "__HASH__";
    static int Run(string[] args) {
        bool verify = args.Length == 1 && args[0] == "--verify";
        string flags = "";
        foreach (string arg in args) {
            if (arg == "--skip-agy" || arg == "--skip-codex") flags += " " + arg;
            else if (!verify) throw new Exception("Options: --verify, --skip-agy, --skip-codex");
        }
        if (flags.Contains("--skip-agy") && flags.Contains("--skip-codex"))
            throw new Exception("Choose at least one host.");
        using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
        using (SHA256 sha = SHA256.Create()) {
            string digest = BitConverter.ToString(sha.ComputeHash(payload)).Replace("-","").ToLowerInvariant();
            if (digest != Expected) throw new Exception("Archive integrity verification failed.");
            Console.WriteLine("BiMo __VERSION__ | Verified package SHA-256 " + digest);
            payload.Position = 0;
            using (ZipArchive zip = new ZipArchive(payload,ZipArchiveMode.Read)) {
                foreach (var required in new string[] {"bin/bimo.mjs","plugins/bimo/dist/server.cjs",
                        "plugins/bimo/dist/app.html",".agents/plugins/marketplace.json"})
                    if (zip.GetEntry(required) == null) throw new Exception("Missing file " + required);
                if (verify) return 0;
                string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "BiMo","packages","__VERSION__-" + Guid.NewGuid().ToString("N").Substring(0,10));
                Console.WriteLine("Installing local marketplace to " + folder);
                zip.ExtractToDirectory(folder);
                var start = new ProcessStartInfo("node.exe","bin/bimo.mjs install --offline --local-marketplace" + flags);
                start.WorkingDirectory = folder;
                start.UseShellExecute = false;
                using (var child = Process.Start(start)) {
                    child.WaitForExit();
                    return child.ExitCode;
                }
            }
        }
    }
    static int Main(string[] args) {
        int code = 1;
        try { code = Run(args); }
        catch (System.ComponentModel.Win32Exception) { Console.Error.WriteLine("Install Node.js 20+ and check PATH."); code=3; }
        catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
        Console.WriteLine("Setup exit code " + code);
        if (args.Length == 0 && !Console.IsInputRedirected) {
            Console.WriteLine("Press Enter to close.");
            Console.ReadLine();
        }
        return code;
    }
}
