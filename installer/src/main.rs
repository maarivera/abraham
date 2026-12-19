//! abraham_setup.exe: installs Abraham on Windows by running it inside WSL. setup_abraham.msi
//! puts it in %LOCALAPPDATA%\Programs\Abraham, adds "Abraham Setup" to the Start menu, and runs it.
//!
//! 1. Installs WSL and Ubuntu if they're missing (Windows asks for admin permission, and may
//!    need a restart; the installer then resumes by itself after sign-in).
//! 2. Downloads Abraham into ~/abraham inside Ubuntu, or updates it, and runs its setup.sh.
//! 3. Adds an "Abraham" shortcut to the desktop and Start menu that starts the app and opens
//!    it in the Windows browser.
//!
//! Options: --cpu, --cuda, --no-models (passed to setup.sh), --distro NAME, --branch NAME,
//! --no-shortcuts. --uninstall (run by the MSI) removes the launcher and shortcuts, not Abraham in Linux.

use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const WSL_SETUP: &str = include_str!("../wsl_setup.sh");
const ICON: &[u8] = include_bytes!("../abraham.ico");
const DEFAULT_DISTRO: &str = "Ubuntu";
const PORT: u16 = 7860;

struct Options {
    distro: Option<String>,
    branch: Option<String>,
    setup_args: Vec<String>,
    shortcuts: bool,
}

const RERUN: &str = "Run \"Abraham Setup\" from the Start menu again";

fn main() {
    if env::args().nth(1).as_deref() == Some("--uninstall") {
        uninstall();
        return;
    }
    enable_colors();
    if let Err(e) = parse_args().and_then(|o| run(&o)) {
        eprintln!("\n\x1b[31mSetup stopped:\x1b[0m {e}");
        pause();
        std::process::exit(1);
    }
}

fn parse_args() -> Result<Options, String> {
    let mut o = Options { distro: None, branch: None, setup_args: vec![], shortcuts: true };
    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--cpu" | "--cuda" | "--no-models" => o.setup_args.push(a),
            "--distro" => o.distro = Some(args.next().ok_or("--distro needs a name")?),
            "--branch" => o.branch = Some(args.next().ok_or("--branch needs a name")?),
            "--no-shortcuts" => o.shortcuts = false,
            "-h" | "--help" | "/?" => {
                println!(
                    "abraham_setup.exe [options]\n\n\
                     Installs WSL and Ubuntu if needed, then Abraham inside Ubuntu.\n\n  \
                     --cpu            install the smaller CPU-only build\n  \
                     --cuda           install the NVIDIA build\n  \
                     --no-models      don't download the separation model now\n  \
                     --distro NAME    use this WSL distribution (default: Ubuntu)\n  \
                     --branch NAME    install this branch of Abraham (default: main)\n  \
                     --no-shortcuts   don't add desktop and Start menu shortcuts"
                );
                pause();
                std::process::exit(0);
            }
            _ => return Err(format!("unknown option {a} (try --help)")),
        }
    }
    Ok(o)
}

fn run(o: &Options) -> Result<(), String> {
    println!("\x1b[1mAbraham setup for Windows\x1b[0m");
    println!("This installs Abraham inside WSL (Windows Subsystem for Linux).");
    println!("You need an internet connection and about 10 GB of free disk space.");

    // ------------------------------------------------------------ WSL and a distribution
    step("Checking WSL");
    let distros = match list_distros() {
        Ok(d) => d,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err("wsl.exe wasn't found. Update Windows (Windows 10 version 2004 or newer, or Windows 11) and try again.".into())
        }
        Err(_) => vec![], // WSL not set up yet: wsl.exe exists but has nothing to list
    };
    let distro = match &o.distro {
        Some(d) => d.clone(),
        None => distros
            .iter()
            .find(|d| d.name.eq_ignore_ascii_case(DEFAULT_DISTRO))
            .or_else(|| distros.iter().find(|d| d.name.to_ascii_lowercase().contains("ubuntu")))
            .map(|d| d.name.clone())
            .unwrap_or_else(|| DEFAULT_DISTRO.into()),
    };

    if !distros.iter().any(|d| d.name.eq_ignore_ascii_case(&distro)) {
        install_distro(&distro)?;
        let now = list_distros().unwrap_or_default();
        if !now.iter().any(|d| d.name.eq_ignore_ascii_case(&distro)) {
            resume_after_restart();
            return Err(format!(
                "{distro} isn't ready yet. If Windows asked you to restart, restart now: \
                 setup continues by itself after you sign in. Otherwise: {RERUN}."
            ));
        }
    }
    clear_resume();
    if let Some(d) = list_distros().unwrap_or_default().iter().find(|d| d.name.eq_ignore_ascii_case(&distro)) {
        if d.version == Some(1) {
            warn(&format!(
                "{distro} runs on WSL 1, which can't use your NVIDIA GPU. To switch it, run \
                 `wsl --set-version {distro} 2` in PowerShell."
            ));
        }
    }
    println!("Using {distro}.");

    // ------------------------------------------------------------ Abraham inside Linux
    let home = app_dir()?;
    fs::create_dir_all(&home).map_err(|e| format!("couldn't create {}: {e}", home.display()))?;
    let script = home.join("wsl_setup.sh");
    fs::write(&script, WSL_SETUP.replace("\r\n", "\n")).map_err(|e| format!("couldn't write {}: {e}", script.display()))?;

    step(&format!("Installing Abraham inside {distro}"));
    println!("The first install downloads about 0.5 GB, or 3 GB with an NVIDIA GPU, and can take a while.");
    let mut args: Vec<String> = vec!["-d".into(), distro.clone(), "--cd".into(), path_str(&home)?, "--exec".into(),
                                     "bash".into(), "wsl_setup.sh".into(), o.branch.clone().unwrap_or_default()];
    args.extend(o.setup_args.iter().cloned());
    let status = wsl().args(&args).status().map_err(|e| format!("couldn't start WSL: {e}"))?;
    if !status.success() {
        return Err(format!("installing Abraham inside Linux failed; see the messages above. {RERUN} to retry."));
    }

    // ------------------------------------------------------------ launcher and shortcuts
    step("Adding the Abraham launcher");
    let launcher = write_launcher(&home, &distro)?;
    println!("  {}", launcher.display());
    if o.shortcuts {
        match make_shortcuts(&home, &launcher) {
            Ok(()) => println!("  Shortcuts: \"Abraham\" on your desktop and in the Start menu"),
            Err(e) => warn(&format!("couldn't add shortcuts ({e}). Start Abraham by double-clicking {}", launcher.display())),
        }
    }

    let start_from = if o.shortcuts { "the \"Abraham\" shortcut on your desktop".to_string() } else { launcher.display().to_string() };
    println!("\n\x1b[32m\x1b[1mAll set!\x1b[0m Start Abraham from {start_from}.");
    println!("It opens in your browser. Keep its window open while you use it, and close it when you're done.");
    println!("Your songs are kept inside Linux, in ~/abraham/library (in File Explorer: \\\\wsl$\\{distro}\\home).");
    print!("\nStart Abraham now? [Y/n] ");
    io::stdout().flush().ok();
    let mut answer = String::new();
    let answered = io::stdin().lock().read_line(&mut answer).unwrap_or(0) > 0;
    if answered && !answer.trim().to_ascii_lowercase().starts_with('n') {
        start_in_new_window(&launcher, &home);
    }
    Ok(())
}

// ---------------------------------------------------------------- WSL helpers

struct Distro {
    name: String,
    version: Option<u8>,
}

fn wsl() -> Command {
    let mut c = Command::new("wsl.exe");
    c.env("WSL_UTF8", "1"); // ask wsl.exe for UTF-8 instead of UTF-16 output
    c
}

/// wsl.exe writes its own messages in UTF-16 unless WSL_UTF8 is honoured (older versions).
fn decode(bytes: &[u8]) -> String {
    let utf16 = bytes.len() >= 2 && bytes.iter().skip(1).step_by(2).filter(|&&b| b == 0).count() * 2 >= bytes.len() / 2;
    let s = if utf16 {
        let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    s.replace(['\u{feff}', '\0'], "")
}

fn list_distros() -> io::Result<Vec<Distro>> {
    let out = wsl().args(["--list", "--verbose"]).stdin(Stdio::null()).output()?;
    if !out.status.success() {
        return Err(io::Error::other("wsl --list failed"));
    }
    Ok(parse_distros(&decode(&out.stdout)))
}

fn parse_distros(text: &str) -> Vec<Distro> {
    let mut distros = vec![];
    for line in text.lines().skip(1) {
        // "* Ubuntu    Running    2": the default is marked with '*', the version comes last.
        let line = line.trim().trim_start_matches('*').trim();
        let mut cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 3 {
            continue;
        }
        let version = cols.pop().and_then(|v| v.parse().ok());
        cols.pop(); // state
        let name = cols.join(" ");
        if !name.to_ascii_lowercase().starts_with("docker-desktop") {
            distros.push(Distro { name, version });
        }
    }
    distros
}

fn install_distro(distro: &str) -> Result<(), String> {
    step(&format!("Installing WSL and {distro}"));
    println!("Windows will ask for permission to make changes: click Yes.");
    println!("When {distro} starts, it asks you to create a Linux username and password.");
    println!("Pick any (the password doesn't show as you type it; remember it).");
    println!("When you then see a prompt ending in $, type \x1b[1mexit\x1b[0m and press Enter to continue.\n");
    let status = wsl()
        .args(["--install", "-d", distro])
        .status()
        .map_err(|e| format!("couldn't run wsl --install: {e}"))?;
    if !status.success() {
        warn("wsl --install reported a problem; checking whether it worked anyway.");
    }
    Ok(())
}

// ---------------------------------------------------------------- resume after a restart

const RUN_ONCE: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\RunOnce";

fn resume_after_restart() {
    let Ok(exe) = env::current_exe() else { return };
    let args: Vec<String> = env::args().skip(1).map(|a| format!("\"{a}\"")).collect();
    let cmd = format!("\"{}\" {}", exe.display(), args.join(" "));
    let _ = Command::new("reg")
        .args(["add", RUN_ONCE, "/v", "AbrahamSetup", "/t", "REG_SZ", "/f", "/d", cmd.trim()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn clear_resume() {
    let _ = Command::new("reg")
        .args(["delete", RUN_ONCE, "/v", "AbrahamSetup", "/f"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

// ---------------------------------------------------------------- launcher

fn app_dir() -> Result<PathBuf, String> {
    env::var_os("LOCALAPPDATA")
        .map(|d| PathBuf::from(d).join("Abraham"))
        .ok_or_else(|| "LOCALAPPDATA isn't set".to_string())
}

fn path_str(p: &Path) -> Result<String, String> {
    p.to_str().map(str::to_owned).ok_or_else(|| format!("unusual characters in {}", p.display()))
}

fn write_launcher(home: &Path, distro: &str) -> Result<PathBuf, String> {
    let launcher = home.join("Abraham.bat");
    let opener = home.join("open_browser.bat");
    let main = [
        "@echo off".to_string(),
        "title Abraham".into(),
        "echo Starting Abraham. It opens in your browser in a few seconds.".into(),
        "echo Keep this window open while you use it, and close it when you're done.".into(),
        "echo.".into(),
        "start \"\" /b cmd /c \"\"%~dp0open_browser.bat\"\"".into(),
        format!("wsl.exe -d {distro} --cd ~ --exec env NO_BROWSER=1 bash abraham/run.sh"),
        "echo.".into(),
        "echo Abraham has stopped.".into(),
        "pause".into(),
    ];
    // WSL distribution names have no spaces, so they're left unquoted: quotes break `for /f`.
    // Wait for the server, then open it: localhost reaches WSL on most PCs, WSL's own address on the rest.
    let opener_lines = [
        "@echo off".to_string(),
        "set \"IP=\"".into(),
        format!("for /f \"tokens=1\" %%i in ('wsl.exe -d {distro} --exec hostname -I 2^>nul') do if not defined IP set \"IP=%%i\""),
        "for /l %%n in (1,1,180) do (".into(),
        format!("  curl.exe -s -o nul --max-time 2 http://localhost:{PORT}/ && (start \"\" http://localhost:{PORT}/ & exit /b)"),
        format!("  if defined IP curl.exe -s -o nul --max-time 2 http://%IP%:{PORT}/ && (start \"\" http://%IP%:{PORT}/ & exit /b)"),
        "  ping -n 2 127.0.0.1 >nul".into(),
        ")".into(),
        format!("echo Abraham didn't answer yet. Open http://localhost:{PORT} in your browser when it's ready."),
    ];
    fs::write(&launcher, main.join("\r\n") + "\r\n").map_err(|e| format!("couldn't write {}: {e}", launcher.display()))?;
    fs::write(&opener, opener_lines.join("\r\n") + "\r\n").map_err(|e| format!("couldn't write {}: {e}", opener.display()))?;
    fs::write(home.join("abraham.ico"), ICON).map_err(|e| format!("couldn't write the icon: {e}"))?;
    Ok(launcher)
}

fn make_shortcuts(home: &Path, launcher: &Path) -> Result<(), String> {
    let q = |p: &Path| -> Result<String, String> { Ok(format!("'{}'", path_str(p)?.replace('\'', "''"))) };
    let ps = format!(
        "$ErrorActionPreference='Stop'; $sh=New-Object -ComObject WScript.Shell; \
         foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {{ \
           $s=$sh.CreateShortcut((Join-Path $dir 'Abraham.lnk')); $s.TargetPath={}; $s.WorkingDirectory={}; \
           $s.IconLocation={}; $s.Description='Abraham music practice app'; $s.Save() }}",
        q(launcher)?,
        q(home)?,
        q(&home.join("abraham.ico"))?
    );
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Undo what setup added on the Windows side. Abraham itself, and your songs, stay inside Linux.
fn uninstall() {
    clear_resume();
    if let Ok(home) = app_dir() {
        let _ = fs::remove_dir_all(home);
    }
    let ps = "foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) { \
              Remove-Item -LiteralPath (Join-Path $dir 'Abraham.lnk') -Force -ErrorAction SilentlyContinue }";
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

// ---------------------------------------------------------------- console

#[cfg(windows)]
fn start_in_new_window(bat: &Path, dir: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x10;
    let _ = Command::new("cmd.exe").arg("/c").arg(bat).current_dir(dir).creation_flags(CREATE_NEW_CONSOLE).spawn();
}

#[cfg(not(windows))]
fn start_in_new_window(_: &Path, _: &Path) {}

fn step(msg: &str) {
    println!("\n\x1b[36m==>\x1b[0m \x1b[1m{msg}\x1b[0m");
}

fn warn(msg: &str) {
    println!("\x1b[33mWarning:\x1b[0m {msg}");
}

fn pause() {
    print!("\nPress Enter to close this window.");
    io::stdout().flush().ok();
    let mut s = String::new();
    io::stdin().lock().read_line(&mut s).ok();
}

#[cfg(windows)]
fn enable_colors() {
    // Turn on ANSI colours in the classic Windows console.
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(n: u32) -> *mut core::ffi::c_void;
        fn GetConsoleMode(h: *mut core::ffi::c_void, m: *mut u32) -> i32;
        fn SetConsoleMode(h: *mut core::ffi::c_void, m: u32) -> i32;
    }
    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    for n in [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        unsafe {
            let h = GetStdHandle(n);
            let mut mode = 0;
            if GetConsoleMode(h, &mut mode) != 0 {
                SetConsoleMode(h, mode | 0x0004); // ENABLE_VIRTUAL_TERMINAL_PROCESSING
            }
        }
    }
}

#[cfg(not(windows))]
fn enable_colors() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utf16_list() {
        let mut bytes = vec![];
        for u in "  NAME              STATE           VERSION\r\n* Ubuntu            Running         2\r\n  docker-desktop    Stopped         2\r\n  Old Debian        Stopped         1\r\n".encode_utf16() {
            bytes.extend(u.to_le_bytes());
        }
        let d = parse_distros(&decode(&bytes));
        assert_eq!(d.len(), 2);
        assert_eq!((d[0].name.as_str(), d[0].version), ("Ubuntu", Some(2)));
        assert_eq!((d[1].name.as_str(), d[1].version), ("Old Debian", Some(1)));
    }

    #[test]
    fn parses_utf8_list() {
        let d = parse_distros(&decode(b"  NAME      STATE           VERSION\n* Ubuntu-24.04    Stopped    2\n"));
        assert_eq!(d[0].name, "Ubuntu-24.04");
    }

    #[test]
    fn parses_real_output() {
        if let Ok(bytes) = std::fs::read(std::env::var("WSL_LIST_SAMPLE").unwrap_or_default()) {
            for d in parse_distros(&decode(&bytes)) {
                println!("{} v{:?}", d.name, d.version);
            }
        }
    }
}
