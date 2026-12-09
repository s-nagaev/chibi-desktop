use std::path::PathBuf;

fn main() {
    tauri_build::build();

    #[cfg(target_os = "macos")]
    link_availability_runtime();
}

/// macOS availability checks (the `@available(macOS 26.0, *)` guards inside
/// whisper's ggml-metal Objective-C sources) compile into calls to
/// `___isPlatformVersionAtLeast`, which lives in the compiler-rt availability
/// runtime (libclang_rt.osx.a). Clang links it automatically for C programs,
/// but the final link is driven by rustc, so we locate it here and pass it as
/// an explicit link argument.
#[cfg(target_os = "macos")]
fn link_availability_runtime() {
    let roots = [
        "/Library/Developer/CommandLineTools/usr/lib/clang",
        "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib/clang",
    ];

    for root in roots {
        let mut versions: Vec<PathBuf> = std::fs::read_dir(root)
            .map(|entries| entries.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        versions.sort();
        for version in versions.iter().rev() {
            let archive = version.join("lib/darwin/libclang_rt.osx.a");
            if archive.is_file() {
                println!("cargo:rustc-link-arg={}", archive.display());
                return;
            }
        }
    }

    println!("cargo:warning=libclang_rt.osx.a not found: @available guards may fail to link");
}
