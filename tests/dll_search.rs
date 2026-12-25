//! The built `onetake-cli` loads the DLLs it imports from System32 only: its PE load configuration
//! carries DependentLoadFlags = LOAD_LIBRARY_SEARCH_SYSTEM32 (build.rs, `/DEPENDENTLOADFLAG:0x800`),
//! so a `vulkan-1.dll` in the current folder or on PATH is never loaded.

#![cfg(all(windows, target_pointer_width = "64"))]

const TOOL: &str = env!("CARGO_BIN_EXE_onetake-cli");
const LOAD_LIBRARY_SEARCH_SYSTEM32: u16 = 0x800;

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// The file offset of a relative virtual address, through the section table.
fn offset_of(bytes: &[u8], pe: usize, rva: u32) -> usize {
    let sections: usize = usize::from(u16_at(bytes, pe + 6));
    let optional_size: usize = usize::from(u16_at(bytes, pe + 20));
    let table: usize = pe + 24 + optional_size;
    for index in 0..sections {
        let section: usize = table + index * 40;
        let virtual_size: u32 = u32_at(bytes, section + 8);
        let virtual_address: u32 = u32_at(bytes, section + 12);
        let raw_offset: u32 = u32_at(bytes, section + 20);
        if rva >= virtual_address && rva < virtual_address + virtual_size {
            return (rva - virtual_address + raw_offset) as usize;
        }
    }
    panic!("RVA {rva:#x} is in no section");
}

/// IMAGE_LOAD_CONFIG_DIRECTORY64.DependentLoadFlags of a 64-bit image.
fn dependent_load_flags(bytes: &[u8]) -> u16 {
    assert_eq!(&bytes[..2], b"MZ");
    let pe: usize = u32_at(bytes, 0x3c) as usize;
    assert_eq!(&bytes[pe..pe + 4], b"PE\0\0");
    let optional: usize = pe + 24;
    assert_eq!(u16_at(bytes, optional), 0x20b, "a PE32+ image");
    // Data directory 10 is the load configuration; the directories start 112 bytes into PE32+.
    let directory: usize = optional + 112 + 10 * 8;
    let rva: u32 = u32_at(bytes, directory);
    assert_ne!(rva, 0, "the image has no load configuration");
    let config: usize = offset_of(bytes, pe, rva);
    // Size, TimeDateStamp, versions, global flags, timeout, six 8-byte fields, ProcessHeapFlags, CSDVersion.
    u16_at(bytes, config + 78)
}

#[test]
fn imported_dlls_load_from_system32_only() -> () {
    let bytes: Vec<u8> = std::fs::read(TOOL).unwrap();
    assert_eq!(
        dependent_load_flags(&bytes),
        LOAD_LIBRARY_SEARCH_SYSTEM32,
        "{TOOL} must be linked with /DEPENDENTLOADFLAG:0x800 (build.rs)"
    );
}
