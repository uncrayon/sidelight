fn main() {
    link_clang_runtime();
    tauri_build::build()
}

/// The speech engine's Metal code (Apple silicon only) checks the macOS version with `@available`,
/// which calls `__isPlatformVersionAtLeast` from clang's runtime library. Rust links without that
/// library, so it is added here.
fn link_clang_runtime() {
    let env = |name: &str| std::env::var(name).unwrap_or_default();
    if env("CARGO_CFG_TARGET_OS") != "macos" || env("CARGO_CFG_TARGET_ARCH") != "aarch64" {
        return;
    }
    let dir = std::process::Command::new("clang")
        .arg("--print-resource-dir")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string());
    let lib = dir.map(|dir| std::path::Path::new(&dir).join("lib/darwin/libclang_rt.osx.a"));
    match lib {
        Some(lib) if lib.exists() => println!("cargo:rustc-link-arg={}", lib.display()),
        _ => println!("cargo:warning=clang's runtime library wasn't found; linking may fail on ___isPlatformVersionAtLeast"),
    }
}
