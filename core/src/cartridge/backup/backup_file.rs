use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::SeekFrom;
use std::io::prelude::*;
use std::path::PathBuf;

use serde::de::{self, Deserialize, Deserializer, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeStruct, Serializer};

use super::BackupMemoryInterface;
use rustboyadvance_utils::write_bin_file;

#[derive(Debug)]
pub struct BackupFile {
    size: usize,
    path: Option<PathBuf>,
    file: Option<File>,
    buffer: Vec<u8>,
    dirty: bool,
}

impl Clone for BackupFile {
    fn clone(&self) -> Self {
        let file = if self.file.is_some() {
            self.path
                .as_ref()
                .and_then(|p| OpenOptions::new().read(true).write(true).open(p).ok())
        } else {
            None
        };
        BackupFile {
            size: self.size,
            path: self.path.clone(),
            file,
            buffer: self.buffer.clone(),
            dirty: self.dirty,
        }
    }
}

impl Serialize for BackupFile {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("BackupFile", 4)?;
        state.serialize_field("size", &self.size)?;
        state.serialize_field("path", &self.path)?;
        state.serialize_field("buffer", &self.buffer)?;
        state.serialize_field("dirty", &self.dirty)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for BackupFile {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct BackupFileVisitor;

        impl<'de> Visitor<'de> for BackupFileVisitor {
            type Value = BackupFile;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct BackupFile")
            }

            fn visit_seq<V>(self, mut seq: V) -> Result<BackupFile, V::Error>
            where
                V: SeqAccess<'de>,
            {
                let size: usize = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                let path: Option<PathBuf> = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                let mut buffer: Vec<u8> = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(2, &self))?;
                let dirty: bool = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(3, &self))?;

                buffer.resize(size, 0xff);
                if let Some(ref p) = path {
                    let mut restored = BackupFile::new(size, Some(p.clone()));
                    restored.buffer = buffer;
                    restored.dirty = dirty;
                    restored.flush();
                    Ok(restored)
                } else {
                    Ok(BackupFile {
                        size,
                        path: None,
                        file: None,
                        buffer,
                        dirty,
                    })
                }
            }
        }

        const FIELDS: &[&str] = &["size", "path", "buffer", "dirty"];
        deserializer.deserialize_struct("BackupFile", FIELDS, BackupFileVisitor)
    }
}

impl BackupFile {
    pub fn new(size: usize, path: Option<PathBuf>) -> BackupFile {
        // TODO handle errors without unwrap
        let mut file: Option<File> = None;
        let buffer = if let Some(path) = &path {
            if !path.is_file() {
                write_bin_file(path, &vec![0xff; size]).unwrap();
            }

            let mut _file = OpenOptions::new()
                .read(true)
                .write(true)
                .open(path)
                .unwrap();

            let mut buffer = Vec::new();
            _file.read_to_end(&mut buffer).unwrap();
            buffer.resize(size, 0xff);

            file = Some(_file);

            buffer
        } else {
            vec![0xff; size]
        };

        BackupFile {
            size,
            path,
            file,
            buffer,
            dirty: false,
        }
    }

    pub fn size(&self) -> usize {
        self.buffer.len()
    }

    pub fn bytes(&self) -> &[u8] {
        &self.buffer
    }

    pub fn bytes_mut(&mut self) -> &mut [u8] {
        &mut self.buffer
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn clear_dirty(&mut self) {
        self.dirty = false;
    }

    pub fn load_bytes(&mut self, data: &[u8]) {
        let copy_len = data.len().min(self.buffer.len());
        self.buffer[..copy_len].copy_from_slice(&data[..copy_len]);
        if copy_len < self.buffer.len() {
            self.buffer[copy_len..].fill(0xff);
        }
        self.dirty = false;
        self.flush();
    }

    pub fn flush(&mut self) {
        if let Some(file) = &mut self.file {
            file.seek(SeekFrom::Start(0)).unwrap();
            file.write_all(&self.buffer).unwrap();
        }
    }
}

impl BackupMemoryInterface for BackupFile {
    fn write(&mut self, offset: usize, value: u8) {
        self.buffer[offset] = value;
        self.dirty = true;
        if let Some(file) = &mut self.file {
            file.seek(SeekFrom::Start(offset as u64)).unwrap();
            file.write_all(&[value]).unwrap();
        }
    }

    fn read(&self, offset: usize) -> u8 {
        self.buffer[offset]
    }

    fn resize(&mut self, new_size: usize) {
        self.size = new_size;
        self.buffer.resize(new_size, 0xff);
        self.flush();
    }
}
