use std::borrow::Cow;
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
    let bytes = text.as_bytes();
    let bytes = &bytes[..bytes.len().min(EOL_SAMPLE_BYTES)];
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
    let bytes = text.as_bytes();
    let Some(first_cr) = bytes.iter().position(|&b| b == b'\r') else {
        return text.to_owned();
    };
    // Chunk-copy between \r bytes (\r is ASCII and never inside multi-byte UTF-8).
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..first_cr]);
    let mut i = first_cr;
    while i < bytes.len() {
        out.push(b'\n');
        i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            2
        } else {
            1
        };
        if let Some(rel) = bytes[i..].iter().position(|&b| b == b'\r') {
            out.extend_from_slice(&bytes[i..i + rel]);
            i += rel;
        } else {
            out.extend_from_slice(&bytes[i..]);
            break;
        }
    }
    match String::from_utf8(out) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

fn push_with_crlf(out: &mut Vec<u8>, text: &str) {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some(rel) = bytes[i..].iter().position(|&b| b == b'\n') {
            out.extend_from_slice(&bytes[i..i + rel]);
            out.extend_from_slice(b"\r\n");
            i += rel + 1;
        } else {
            out.extend_from_slice(&bytes[i..]);
            break;
        }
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

pub fn encode_text_cow(content: &str, eol: LineEnding, encoding: FileEncoding) -> Cow<'_, [u8]> {
    let clean_lf = !content.contains('\r');
    match (encoding, eol, clean_lf) {
        (FileEncoding::Utf8, LineEnding::LF, true) => Cow::Borrowed(content.as_bytes()),
        (FileEncoding::Utf8, LineEnding::CRLF, true) => {
            if !content.contains('\n') {
                return Cow::Borrowed(content.as_bytes());
            }
            let mut out = Vec::with_capacity(content.len() + content.len() / 16);
            push_with_crlf(&mut out, content);
            Cow::Owned(out)
        }
        (FileEncoding::Utf8bom, LineEnding::LF, true) => {
            let mut out = Vec::with_capacity(3 + content.len());
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(content.as_bytes());
            Cow::Owned(out)
        }
        (FileEncoding::Utf8bom, LineEnding::CRLF, true) => {
            let mut out = Vec::with_capacity(3 + content.len() + content.len() / 16);
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            push_with_crlf(&mut out, content);
            Cow::Owned(out)
        }
        _ => {
            let text = apply_eol(content, eol);
            let vec = match encoding {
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
            };
            Cow::Owned(vec)
        }
    }
}

#[allow(dead_code)]
pub fn encode_text(content: &str, eol: LineEnding, encoding: FileEncoding) -> Vec<u8> {
    encode_text_cow(content, eol, encoding).into_owned()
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
        "md" | "markdown" | "mdx" => "markdown",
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_eol_handles_mixed_and_utf8() {
        assert_eq!(normalize_eol_to_lf(""), "");
        assert_eq!(normalize_eol_to_lf("plain"), "plain");
        assert_eq!(normalize_eol_to_lf("\r"), "\n");
        assert_eq!(normalize_eol_to_lf("\r\n"), "\n");
        assert_eq!(normalize_eol_to_lf("a\r\nbé🚀\rc\r\n"), "a\nbé🚀\nc\n");
    }

    #[test]
    fn detect_eol_ignores_mid_utf8_at_sample_boundary() {
        let mut s = "line1\n".to_owned();
        s.push_str(&"a".repeat(EOL_SAMPLE_BYTES - 1 - s.len()));
        s.push('é'); // spans bytes EOL_SAMPLE_BYTES-1..EOL_SAMPLE_BYTES+1
        s.push_str(&"x\r\n".repeat(10));
        // Prefix has LF, later bytes have CRLF; prefix must still win cleanly.
        assert_eq!(detect_eol(&s), LineEnding::LF);
    }

    #[test]
    fn encode_text_cow_borrows_clean_utf8_lf() {
        let src = "hello\nworld";
        let out = encode_text_cow(src, LineEnding::LF, FileEncoding::Utf8);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out.as_ref(), b"hello\nworld");

        let crlf = encode_text_cow(src, LineEnding::CRLF, FileEncoding::Utf8);
        assert_eq!(crlf.as_ref(), b"hello\r\nworld");

        let bom = encode_text_cow(src, LineEnding::CRLF, FileEncoding::Utf8bom);
        assert_eq!(bom.as_ref(), b"\xEF\xBB\xBFhello\r\nworld");
    }
}
