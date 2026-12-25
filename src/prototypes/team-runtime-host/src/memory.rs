use std::{collections::HashMap, fs::File, path::{Path, PathBuf}};

const MIB: u64 = 1024 * 1024;
const RESERVE: u64 = 512 * MIB;
pub type Permit = Option<File>;

pub struct Budget {
    limit: u64,
    root: u32,
    directory: PathBuf,
}

impl Budget {
    pub fn new(database: &Path) -> Result<Self, String> {
        let limit = match std::env::var_os("TEAMHARNESS_MEMORY_LIMIT") {
            None => 0,
            Some(raw) => raw.to_str().and_then(|value| value.parse::<u64>().ok())
                .filter(|value| (1..=65536).contains(value)).ok_or("invalid TEAMHARNESS_MEMORY_LIMIT")? * MIB,
        };
        if limit != 0 && !cfg!(any(target_os = "linux", target_os = "macos")) {
            return Err("memory_limit requires Linux or macOS".into());
        }
        let root = std::env::var("TEAMHARNESS_API_PID").ok().and_then(|value| value.parse().ok())
            .unwrap_or_else(std::process::id);
        let parent = database.parent().ok_or("missing database directory")?;
        let directory = if parent.extension().is_some_and(|ext| ext == "conversations") {
            parent.parent().ok_or("missing root database directory")?
        } else { parent };
        Ok(Self { limit, root, directory: directory.into() })
    }

    pub fn acquire(&self) -> Result<Permit, String> {
        if self.limit == 0 { return Ok(None); }
        self.reserve(|| headroom(self.root, self.limit)).map(Some).ok_or_else(|| "memory_limit".into())
    }

    fn reserve(&self, available: impl FnOnce() -> Option<u64>) -> Option<File> {
        let mut permit = None;
        let mut reserved = RESERVE;
        for index in 0..self.limit / RESERVE {
            let path = self.directory.join(format!(".teamharness-memory-{index}.lock"));
            match crate::operations::lease(&path) {
                Ok(file) if permit.is_none() => permit = Some(file),
                Ok(_) => (),
                Err(_) => reserved += RESERVE,
            }
        }
        let permit = permit?;
        (available()? >= reserved).then_some(permit)
    }
}

fn tree_bytes(root: u32, processes: impl Iterator<Item = (u32, u32, u64)>) -> Option<u64> {
    let mut children = HashMap::<u32, Vec<u32>>::new();
    let mut sizes = HashMap::new();
    for (pid, parent, kib) in processes {
        children.entry(parent).or_default().push(pid);
        sizes.insert(pid, kib);
    }
    let mut pending = vec![root];
    let mut total = 0u64;
    while let Some(pid) = pending.pop() {
        total = total.checked_add(sizes.remove(&pid)?)?;
        pending.extend(children.remove(&pid).unwrap_or_default());
    }
    total.checked_mul(1024)
}

#[cfg(target_os = "macos")]
fn headroom(root: u32, limit: u64) -> Option<u64> {
    let output = std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,rss="]).output().ok()?;
    if !output.status.success() { return None; }
    let rows = std::str::from_utf8(&output.stdout).ok()?.lines().filter_map(|line| {
        let mut fields = line.split_whitespace();
        Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
    });
    limit.checked_sub(tree_bytes(root, rows)?)
}

#[cfg(target_os = "linux")]
fn headroom(root: u32, limit: u64) -> Option<u64> {
    use std::fs;
    let rows = fs::read_dir("/proc").ok()?.filter_map(|entry| {
        let entry = entry.ok()?;
        let pid = entry.file_name().to_str()?.parse().ok()?;
        let status = fs::read_to_string(entry.path().join("status")).ok()?;
        let field = |key| status.lines().find_map(|line| line.strip_prefix(key))?.split_whitespace().next();
        Some((pid, field("PPid:")?.parse().ok()?, field("VmRSS:")?.parse().ok()?))
    });
    let mut free = limit.checked_sub(tree_bytes(root, rows)?)?;
    let info = fs::read_to_string("/proc/meminfo").ok()?;
    let available = info.lines().find_map(|line| line.strip_prefix("MemAvailable:"))?
        .split_whitespace().next()?.parse::<u64>().ok()?;
    free = free.min(available.checked_mul(1024)?);
    if let Ok(max) = fs::read_to_string("/sys/fs/cgroup/memory.max") {
        if max.trim() != "max" {
            let current = fs::read_to_string("/sys/fs/cgroup/memory.current").ok()?;
            free = free.min(max.trim().parse::<u64>().ok()?.saturating_sub(current.trim().parse().ok()?));
        }
    }
    Some(free)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn headroom(_: u32, _: u64) -> Option<u64> { None }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_nested_commands_but_not_unrelated_processes() {
        let rows = [(4, 3, 5), (2, 1, 10), (3, 2, 20), (5, 1, 100)];
        assert_eq!(tree_bytes(2, rows.into_iter()), Some(35 * 1024));
        assert_eq!(tree_bytes(6, rows.into_iter()), None);
    }

    #[test]
    fn shared_reservations_release_even_when_sampling_fails() {
        let directory = std::env::temp_dir().join(format!("memory-test-{}-{}", std::process::id(), crate::now()));
        std::fs::create_dir(&directory).unwrap();
        let budget = Budget { directory: directory.clone(), limit: 3 * RESERVE, root: 1 };
        let first = budget.reserve(|| Some(RESERVE)).unwrap();
        let second = budget.reserve(|| Some(2 * RESERVE)).unwrap();
        drop(first);
        assert!(budget.reserve(|| Some(2 * RESERVE - 1)).is_none());
        drop(second);
        assert!(budget.reserve(|| None).is_none());
        assert!(budget.reserve(|| Some(RESERVE)).is_some());
        std::fs::remove_dir_all(directory).unwrap();
    }
}
