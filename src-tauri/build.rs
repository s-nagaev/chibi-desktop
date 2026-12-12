fn main() {
    tauri_build::build();

    #[cfg(target_os = "macos")]
    link_availability_runtime();
}

// macOS availability checks (the `@available(macOS 26.0, *)` guards inside
// whisper's ggml-metal Objective-C sources) compile into calls to
// `___isPlatformVersionAtLeast`, which lives in the compiler-rt availability
// runtime (libclang_rt.osx.a). Clang links it automatically for C programs,
// but the final link is driven by rustc, so we locate it here and pass it as
// an explicit link argument.
#[cfg(target_os = "macos")]
fn link_availability_runtime() {
    use std::path::PathBuf;
    use std::process::Command;

    let mut roots = vec![
        "/Library/Developer/CommandLineTools/usr/lib/clang".to_string(),
        "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib/clang"
            .to_string(),
    ];
    if let Ok(output) = Command::new("xcode-select").arg("-p").output()
        && output.status.success()
    {
        let developer_dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
        roots.insert(
            0,
            format!("{developer_dir}/Toolchains/XcodeDefault.xctoolchain/usr/lib/clang"),
        );
    }

    for root in roots {
        let mut versions: Vec<(Vec<u64>, PathBuf)> = std::fs::read_dir(&root)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter_map(|path| {
                        let name = path.file_name()?.to_string_lossy().into_owned();
                        let numbers: Vec<u64> = name
                            .split('.')
                            .map(|part| part.parse().unwrap_or(0))
                            .collect();
                        Some((numbers, path))
                    })
                    .collect()
            })
            .unwrap_or_default();
        versions.sort();
        for (_, version) in versions.iter().rev() {
            let archive = version.join("lib/darwin/libclang_rt.osx.a");
            if archive.is_file() {
                println!("cargo:rustc-link-arg={}", archive.display());
                return;
            }
        }
    }

    println!(
        "cargo:warning=libclang_rt.osx.a not found (install Xcode Command Line Tools): \
         @available guards may fail to link"
    );
}
