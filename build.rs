fn main() -> std::io::Result<()> {
    println!("cargo:rerun-if-changed=assets/onetake.ico");
    println!("cargo:rerun-if-changed=assets/onetake-cli.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // transcribe-cpp-sys links vulkan-1.lib by name; the Vulkan SDK's Lib folder has it.
        println!("cargo:rerun-if-env-changed=VULKAN_SDK");
        if let Some(sdk) = std::env::var_os("VULKAN_SDK") {
            let lib: std::path::PathBuf = std::path::Path::new(&sdk).join("Lib");
            println!("cargo:rustc-link-search=native={}", lib.display());
        }
        // The DLLs onetake-cli imports (vulkan-1.dll among them) are loaded from System32 only,
        // never from the current folder or PATH, where another program could plant its own
        // (LOAD_LIBRARY_SEARCH_SYSTEM32 as the image's DependentLoadFlags). Every DLL it imports
        // is a system one: the C runtime is linked statically.
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            println!("cargo:rustc-link-arg-bin=onetake-cli=/DEPENDENTLOADFLAG:0x800");
        }
        // The command line reads and writes UTF-8 and accepts paths beyond MAX_PATH.
        winresource::WindowsResource::new()
            .set_icon("assets/onetake.ico")
            .set("ProductName", "OneTake")
            .set("FileDescription", "OneTake command-line recorder")
            .set("OriginalFilename", "onetake-cli.exe")
            .set("InternalName", "onetake-cli")
            .set_manifest_file("assets/onetake-cli.manifest")
            .compile_for("onetake-cli")?;
    }
    Ok(())
}
