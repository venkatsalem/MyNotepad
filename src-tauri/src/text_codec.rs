use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use encoding_rs::{EncoderResult, UTF_16BE, UTF_16LE, WINDOWS_1252};
use rand::RngCore;

use crate::types::{FileEncoding, LineEnding};

const BINARY_SNIFF_BYTES: usize = 8192;
/// Line endings are decided from a prefix: a 1 MB file with one stray CRLF at
/// the end should not turn into a full-document scan at open time.
const EOL_SAMPLE_BYTES: usize = 64 * 1024;

pub struct DecodedText {
    pub content: String,
    pub eol: LineEnding,
    pub encoding: FileEncoding,
}

/// Decode owned file bytes with BOM detection, binary guard, UTF-8 /
/// Windows-1252 fallback, and line-ending normalization.
///
/// Clean UTF-8/LF files (the common case) are validated in place and handed
/// back without extra copies.
pub fn decode_bytes(bytes: Vec<u8>, file_path: &Path) -> Result<DecodedText, String> {
    let (raw, encoding) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let rest = &bytes[3..];
        sniff_binary(rest, file_path)?;
        let (cow, _, _) = encoding_rs::UTF_8.decode(rest);
        (cow.into_owned(), FileEncoding::Utf8bom)
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        let rest = &bytes[2..];
        let (cow, _) = UTF_16LE.decode_without_bom_handling(rest);
        (cow.into_owned(), FileEncoding::Utf16le)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let rest = &bytes[2..];
        let (cow, _) = UTF_16BE.decode_without_bom_handling(rest);
        (cow.into_owned(), FileEncoding::Utf16be)
    } else {
        sniff_binary(&bytes, file_path)?;
        match String::from_utf8(bytes) {
            Ok(text) => (text, FileEncoding::Utf8),
            Err(err) => {
                let raw_bytes = err.into_bytes();
                let (cow, _) = WINDOWS_1252.decode_without_bom_handling(&raw_bytes);
                (cow.into_owned(), FileEncoding::Windows1252)
            }
        }
    };

    let eol = detect_eol(&raw);
    let content = if raw.contains('\r') {
        normalize_eol_to_lf(&raw)
    } else {
        raw
    };

    Ok(DecodedText {
        content,
        eol,
        encoding,
    })
}

/// Reject obvious binaries from the first chunk of the file before reading it
/// all, so dropping a huge .exe into the editor cannot stall or OOM the app.
pub fn sniff_binary(bytes: &[u8], file_path: &Path) -> Result<(), String> {
    let sample = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
    if sample.contains(&0) {
        return Err(format!(
            "Cannot open \"{}\" because it appears to be a binary file.",
            file_path.display()
        ));
    }
    Ok(())
}

pub fn detect_eol(text: &str) -> LineEnding {
    let sample = text.get(..EOL_SAMPLE_BYTES).unwrap_or(text);
    let bytes = sample.as_bytes();
    let mut crlf = 0usize;
    let mut lf_only = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            crlf += 1;
            i += 2;
        } else if bytes[i] == b'\n' {
            lf_only += 1;
            i += 1;
        } else {
            i += 1;
        }
    }
    if crlf == 0 && lf_only == 0 {
        if cfg!(windows) {
            LineEnding::CRLF
        } else {
            LineEnding::LF
        }
    } else if crlf >= lf_only && crlf > 0 {
        LineEnding::CRLF
    } else {
        LineEnding::LF
    }
}

pub fn normalize_eol_to_lf(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_owned();
    }
    // Byte-level copy: \r is ASCII and never part of a multi-byte sequence.
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\r' {
            out.push(b'\n');
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    match String::from_utf8(out) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

pub fn apply_eol(content: &str, eol: LineEnding) -> String {
    let lf = if content.contains('\r') {
        normalize_eol_to_lf(content)
    } else {
        content.to_owned()
    };
    match eol {
        LineEnding::LF => lf,
        LineEnding::CRLF => {
            if lf.contains('\n') {
                lf.replace('\n', "\r\n")
            } else {
                lf
            }
        }
    }
}

pub fn encode_text(content: &str, eol: LineEnding, encoding: FileEncoding) -> Vec<u8> {
    let text = apply_eol(content, eol);
    match encoding {
        FileEncoding::Utf8 => text.into_bytes(),
        FileEncoding::Utf8bom => {
            let mut out = Vec::with_capacity(3 + text.len());
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(text.as_bytes());
            out
        }
        FileEncoding::Utf16le => {
            let mut out = Vec::with_capacity(2 + text.len() * 2);
            out.extend_from_slice(&[0xFF, 0xFE]);
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        FileEncoding::Utf16be => {
            let mut out = Vec::with_capacity(2 + text.len() * 2);
            out.extend_from_slice(&[0xFE, 0xFF]);
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
        FileEncoding::Windows1252 => encode_windows_1252(&text),
    }
}

fn encode_windows_1252(text: &str) -> Vec<u8> {
    let mut encoder = WINDOWS_1252.new_encoder();
    let mut out = Vec::with_capacity(text.len());
    let mut input = text;
    let mut buf = [0u8; 4096];

    loop {
        let (res, read, written) =
            encoder.encode_from_utf8_without_replacement(input, &mut buf, true);
        out.extend_from_slice(&buf[..written]);
        input = &input[read..];
        match res {
            EncoderResult::InputEmpty => break,
            EncoderResult::OutputFull => continue,
            EncoderResult::Unmappable(_) => {
                out.push(b'?');
            }
        }
    }
    out
}

/// Write bytes directly to a file path (preserving target inode/symlinks/metadata when existing).
pub fn write_text_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
        }
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    file.write_all(bytes)
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    file.flush()
        .map_err(|e| format!("Failed to flush {}: {}", path.display(), e))?;
    Ok(())
}

fn temp_sibling(path: &Path) -> std::path::PathBuf {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut suffix = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut suffix);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tmpfile");
    let tmp_name = format!(
        ".{}.tmp.{}.{:02x}{:02x}{:02x}",
        file_name,
        std::process::id(),
        suffix[0],
        suffix[1],
        suffix[2]
    );
    parent.join(tmp_name)
}

/// Atomically write bytes using a sibling temp file followed by rename.
/// `sync_all` is included, for explicit saves and encrypted vault writes.
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;

    let tmp_path = temp_sibling(path);
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to write temp file {}: {}",
                tmp_path.display(),
                e
            ));
        }
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to rename {} to {}: {}",
            tmp_path.display(),
            path.display(),
            e
        ));
    }
    Ok(())
}

/// Atomic rename without the per-write fsync. Used for draft/session files,
/// which are written on typing debounce and must stay cheap.
pub fn write_file_atomic_fast(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;

    let tmp_path = temp_sibling(path);
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;
        if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to write temp file {}: {}",
                tmp_path.display(),
                e
            ));
        }
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to rename {} to {}: {}",
            tmp_path.display(),
            path.display(),
            e
        ));
    }
    Ok(())
}

pub fn detect_language(file_path: &Path) -> &'static str {
    let base = file_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    if base == "dockerfile" {
        return "dockerfile";
    }
    if base == "makefile" {
        return "makefile";
    }
    if base.starts_with(".env") {
        return "ini";
    }

    let ext = Path::new(&base)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    match ext {
        "txt" | "log" => "plaintext",
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "json" | "jsonc" => "json",
        "html" | "htm" => "html",
        "css" => "css",
        "scss" => "scss",
        "less" => "less",
        "md" | "mdx" => "markdown",
        "py" => "python",
        "rs" => "rust",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "cs" => "csharp",
        "c" | "cpp" | "cc" | "cxx" | "h" | "hpp" => "cpp",
        "rb" => "ruby",
        "php" => "php",
        "sh" | "bash" | "zsh" => "shell",
        "ps1" | "psm1" => "powershell",
        "sql" => "sql",
        "yaml" | "yml" => "yaml",
        "toml" | "ini" | "conf" | "reg" => "ini",
        "xml" | "csproj" | "svg" => "xml",
        "dockerfile" => "dockerfile",
        "bat" | "cmd" => "bat",
        "graphql" | "gql" => "graphql",
        "proto" => "protobuf",
        _ => "plaintext",
    }
}
