use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use encoding_rs::{EncoderResult, UTF_16BE, UTF_16LE, WINDOWS_1252};
use rand::RngCore;

use crate::types::{FileEncoding, LineEnding};

const BINARY_SNIFF_BYTES: usize = 8192;

pub struct DecodedText {
    pub content: String,
    pub eol: LineEnding,
    pub encoding: FileEncoding,
}

/// Decode raw file bytes with BOM detection, binary guard, UTF-8 / Windows-1252 fallback,
/// and line-ending normalization.
pub fn decode_bytes(bytes: &[u8], file_path: &Path) -> Result<DecodedText, String> {
    let (raw_text, encoding) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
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
        sniff_binary(bytes, file_path)?;
        match std::str::from_utf8(bytes) {
            Ok(s) => (s.to_owned(), FileEncoding::Utf8),
            Err(_) => {
                let (cow, _) = WINDOWS_1252.decode_without_bom_handling(bytes);
                (cow.into_owned(), FileEncoding::Windows1252)
            }
        }
    };

    let eol = detect_eol(&raw_text);
    let normalized = normalize_eol_to_lf(&raw_text);

    Ok(DecodedText {
        content: normalized,
        eol,
        encoding,
    })
}

fn sniff_binary(bytes: &[u8], file_path: &Path) -> Result<(), String> {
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
    let bytes = text.as_bytes();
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
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn apply_eol(content: &str, eol: LineEnding) -> String {
    let lf = normalize_eol_to_lf(content);
    match eol {
        LineEnding::LF => lf,
        LineEnding::CRLF => lf.replace('\n', "\r\n"),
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
            let utf16: Vec<u16> = text.encode_utf16().collect();
            let mut out = Vec::with_capacity(2 + utf16.len() * 2);
            out.extend_from_slice(&[0xFF, 0xFE]);
            for unit in utf16 {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        FileEncoding::Utf16be => {
            let utf16: Vec<u16> = text.encode_utf16().collect();
            let mut out = Vec::with_capacity(2 + utf16.len() * 2);
            out.extend_from_slice(&[0xFE, 0xFF]);
            for unit in utf16 {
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
        let (res, read, written) = encoder.encode_from_utf8_without_replacement(input, &mut buf, true);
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

/// Atomically write bytes using a sibling temp file followed by rename.
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;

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
    let tmp_path = parent.join(tmp_name);

    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to write temp file {}: {}", tmp_path.display(), e));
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
        "cpp" | "cc" | "cxx" | "h" | "hpp" => "cpp",
        "c" => "c",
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
