use std::{collections::{HashMap, HashSet}, fs::File, path::{Path, PathBuf}, time::{Duration, Instant}};

const MIB: u64 = 1024 * 1024;
const MARGIN: u64 = 128 * MIB;
const WORKER: u64 = 192 * MIB;
const BASH: u64 = 64 * MIB;
const BURST: usize = 16;

pub struct Permit(Option<(File, Instant)>);

impl Permit {
    pub fn expire(&mut self) {
        if self.0.as_ref().is_some_and(|(_, until)| Instant::now() >= *until) {
            self.0 = None;
        }
    }
}

pub struct Budget {
    limit: u64,
    bash_limit: u64,
    root: u32,
    directory: PathBuf,
    pool: Option<PathBuf>,
}

#[derive(Default)]
pub struct Actions {
    pub bash: HashSet<u32>,
    pub retire: HashSet<u32>,
    pub kill: Option<u32>,
    pub fast: bool,
    pub free: Option<u64>,
}

#[derive(Default)]
pub struct Monitor {
    previous: Option<(Instant, u64)>,
}

impl Monitor {
    fn urgent(&mut self, free: u64) -> bool {
        let now = Instant::now();
        self.previous.replace((now, free)).is_some_and(|(at, previous)| {
            let elapsed = now.duration_since(at);
            elapsed <= Duration::from_secs(2) && elapsed >= Duration::from_millis(50) &&
                previous.saturating_sub(free) as f64 > free as f64 * elapsed.as_secs_f64() / 2.0
        })
    }
}

impl Budget {
    pub fn new(database: &Path) -> Result<Self, String> {
        let limit = match std::env::var_os("TEAMHARNESS_MEMORY_LIMIT") {
            None => 0,
            Some(raw) => raw.to_str().and_then(|value| value.parse::<u64>().ok())
                .filter(|value| (1..=65536).contains(value)).ok_or("invalid TEAMHARNESS_MEMORY_LIMIT")? * MIB,
        };
        let root = std::env::var("TEAMHARNESS_API_PID").ok().and_then(|value| value.parse().ok())
            .unwrap_or_else(std::process::id);
        let parent = database.parent().ok_or("missing database directory")?;
        let directory = if parent.extension().is_some_and(|ext| ext == "conversations") {
            parent.parent().ok_or("missing root database directory")?
        } else { parent };
        let bash_limit = match std::env::var_os("TEAMHARNESS_PER_BASH_MB").or_else(|| std::env::var_os("PER_BASH_MB")) {
            Some(raw) => raw.to_str().and_then(|value| value.parse::<u64>().ok())
                .filter(|value| (1..=65536).contains(value)).ok_or("invalid TEAMHARNESS_PER_BASH_MB")? * MIB,
            None => 0,
        };
        if (limit != 0 || bash_limit != 0) && !cfg!(any(target_os = "linux", target_os = "macos")) {
            return Err("memory_limit requires Linux or macOS".into());
        }
        let pool = std::env::var_os("TEAMHARNESS_JOB_CGROUP").map(PathBuf::from);
        if let Some(path) = &pool {
            if !cfg!(target_os = "linux") || limit == 0 || !path.starts_with("/sys/fs/cgroup")
                || path == Path::new("/sys/fs/cgroup") || path.canonicalize().ok().as_ref() != Some(path)
                || !std::fs::read_to_string(path.join("memory.max")).ok()
                    .is_some_and(|max| max.trim().parse::<u64>().is_ok_and(|value| value > 0)) {
                return Err("TEAMHARNESS_JOB_CGROUP requires a delegated Linux cgroup v2 leaf with finite memory.max and memory_limit".into());
            }
            let members = std::fs::read_to_string(path.join("cgroup.procs"))
                .map_err(|error| format!("cannot inspect job cgroup: {error}"))?;
            if members.lines().filter_map(|line| line.parse::<u32>().ok())
                .any(|pid| pid == root || pid == std::process::id()) {
                return Err("job cgroup must not contain the API or runtime host".into());
            }
            std::fs::OpenOptions::new().write(true).open(path.join("cgroup.procs"))
                .map_err(|error| format!("job cgroup is not writable: {error}"))?;
        }
        Ok(Self { limit, bash_limit: if limit == 0 { bash_limit } else { bash_limit.min(limit) }, root, directory: directory.into(), pool })
    }

    pub fn isolate(&self, command: &mut std::process::Command) -> Result<(), String> {
        let Some(pool) = &self.pool else { return Ok(()) };
        #[cfg(unix)]
        {
            use std::os::{fd::AsRawFd, unix::process::CommandExt};
            let procs = std::fs::OpenOptions::new().write(true).open(pool.join("cgroup.procs"))
                .map_err(|error| format!("job cgroup unavailable: {error}"))?;
            unsafe {
                command.pre_exec(move || {
                    if libc::write(procs.as_raw_fd(), b"0".as_ptr().cast(), 1) != 1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        Ok(())
    }

    fn sample(&self, rows: &[Process]) -> Option<Sample> {
        let mut sample = headroom(self.root, self.limit, rows)?;
        if let Some(pool) = &self.pool {
            sample.include(group_sample(pool)?);
        }
        Some(sample)
    }

    pub fn acquire(&self) -> Result<Permit, String> {
        self.admit(WORKER)
    }

    pub fn bash(&self) -> Result<Permit, String> {
        self.admit(BASH)
    }

    fn admit(&self, cost: u64) -> Result<Permit, String> {
        if self.limit == 0 { return Ok(Permit(None)); }
        self.reserve(cost, || {
            let sample = self.sample(&processes()?)?;
            (!self.update_gate(sample)?).then_some(sample.free)
        })
            .map(|file| Permit(Some((file, Instant::now() + SAMPLE_INTERVAL))))
            .ok_or_else(|| "memory_limit".into())
    }

    fn reserve(&self, cost: u64, available: impl FnOnce() -> Option<u64>) -> Option<File> {
        let mut permit = None;
        let mut reserved = MARGIN + cost;
        let other = if cost == WORKER { BASH } else { WORKER };
        for bytes in [cost, other] {
            let kind = if bytes == WORKER { "worker" } else { "bash" };
            for index in 0..BURST {
                let path = self.directory.join(format!(".teamharness-memory-{kind}-{index}.lock"));
                match crate::operations::lease(&path) {
                    Ok(file) if cost == bytes && permit.is_none() => permit = Some(file),
                    Ok(_) => (),
                    Err(_) => reserved += bytes,
                }
            }
        }
        let permit = permit?;
        (available()? >= reserved).then_some(permit)
    }

    fn update_gate(&self, sample: Sample) -> Option<bool> {
        let lock = crate::operations::lease(&self.directory.join(".teamharness-memory-gate.lock")).ok()?;
        let paused = lock.metadata().ok()?.len() != 0;
        let next = sample.high || (paused && !sample.low);
        if next != paused { lock.set_len(u64::from(next)).ok()?; }
        Some(next)
    }

    pub fn blocked(&self) -> bool {
        self.limit != 0 && processes().and_then(|rows| self.sample(&rows))
            .and_then(|sample| self.update_gate(sample)).unwrap_or(true)
    }

    pub fn snapshot(&self) -> Option<String> {
        if self.limit == 0 { return None; }
        let rows = processes()?;
        let rss = tree_bytes(self.root, rows.iter().map(|row| (row.pid, row.parent, row.kib)))?;
        let state = match self.sample(&rows).and_then(|sample| self.update_gate(sample)) {
            Some(false) => "开放",
            Some(true) => "暂停",
            None => "未知",
        };
        Some(format!("服务进程树 RSS {}/{} MiB（{:.1}%），内存准入：{state}",
            rss / MIB, self.limit / MIB, 100.0 * rss as f64 / self.limit as f64))
    }

    fn claim_pressure_action(&self, interval: Duration) -> bool {
        use std::io::Write;
        let path = self.directory.join(".teamharness-memory-pressure.lock");
        let Ok(mut lock) = crate::operations::lease(&path) else { return false };
        let Ok(metadata) = lock.metadata() else { return false };
        if metadata.len() != 0 && metadata.modified().ok().and_then(|time| time.elapsed().ok())
            .is_some_and(|elapsed| elapsed < interval) {
            return false;
        }
        lock.write_all(b"1").is_ok()
    }

    pub fn watch(&self, monitor: &mut Monitor, pids: impl Iterator<Item = u32>,
        workers: impl Iterator<Item = (u32, bool)>) -> Actions {
        let actions = Actions::default();
        if self.limit == 0 && self.bash_limit == 0 { return actions; }
        let mut pids = pids.peekable();
        if self.limit == 0 && pids.peek().is_none() { return actions; }
        let Some(rows) = processes() else {
            eprintln!("memory watchdog: process sample unavailable");
            return actions;
        };
        let sample = (self.limit != 0).then(|| self.sample(&rows)).flatten();
        if let Some(sample) = sample { self.update_gate(sample); }
        self.decide(monitor, sample, &rows, pids, workers)
    }

    fn decide(&self, monitor: &mut Monitor, sample: Option<Sample>, rows: &[Process],
        pids: impl Iterator<Item = u32>, workers: impl Iterator<Item = (u32, bool)>) -> Actions {
        let mut actions = Actions::default();
        let mut reclaim = false;
        let mut emergency = false;
        let mut candidate = None;
        if let Some(sample) = sample {
            actions.free = Some(sample.free);
            let urgent = monitor.urgent(sample.free);
            actions.fast = sample.percent >= 75 || urgent || sample.free < MARGIN;
            reclaim = sample.percent >= 90 || sample.free < 64 * MIB;
            emergency = sample.percent >= 95 || sample.free < 64 * MIB || (urgent && reclaim);
            let sizes: HashMap<_, _> = rows.iter().map(|row| (row.pid, row.kib * 1024)).collect();
            for (pid, protected) in workers {
                let Some(&size) = sizes.get(&pid) else { continue };
                if size >= 512 * MIB || (actions.fast && size >= 192 * MIB) {
                    actions.retire.insert(pid);
                }
                if size >= 128 * MIB && (emergency || (reclaim && size >= 768 * MIB && !protected)) {
                    candidate = candidate.max(Some((!protected, size, pid)));
                }
            }
        }
        if !reclaim && self.bash_limit == 0 { return actions; }
        let mut largest = None;
        for pid in pids {
            let bytes = group_bytes(pid, rows);
            if self.bash_limit != 0 && bytes > self.bash_limit { actions.bash.insert(pid); }
            if bytes >= BASH && largest.is_none_or(|(_, size)| bytes > size) {
                largest = Some((pid, bytes));
            }
        }
        if actions.bash.is_empty() && reclaim && (candidate.is_some() || largest.is_some())
            && self.claim_pressure_action(if emergency { FAST_INTERVAL } else { SAMPLE_INTERVAL }) {
            match (candidate, largest) {
                (Some((true, size, pid)), Some((_, bash))) if size > bash => actions.kill = Some(pid),
                (_, Some((pid, _))) => { actions.bash.insert(pid); }
                (Some((_, _, pid)), None) => actions.kill = Some(pid),
                _ => (),
            }
        }
        actions
    }
}

pub const SAMPLE_INTERVAL: Duration = Duration::from_millis(500);
pub const FAST_INTERVAL: Duration = Duration::from_millis(150);
pub const QUEUE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
struct Process {
    pid: u32,
    parent: u32,
    group: u32,
    kib: u64,
}

fn group_bytes(leader: u32, rows: &[Process]) -> u64 {
    let mut members = HashSet::from([leader]);
    let mut children = HashMap::<u32, Vec<u32>>::new();
    for row in rows {
        if row.group == leader { members.insert(row.pid); }
        children.entry(row.parent).or_default().push(row.pid);
    }
    let mut pending: Vec<_> = members.iter().copied().collect();
    while let Some(pid) = pending.pop() {
        for child in children.remove(&pid).unwrap_or_default() {
            if members.insert(child) { pending.push(child); }
        }
    }
    rows.iter().filter(|row| members.contains(&row.pid)).map(|row| row.kib).sum::<u64>() * 1024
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
fn processes() -> Option<Vec<Process>> {
    let output = std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,pgid=,rss="]).output().ok()?;
    if !output.status.success() { return None; }
    let rows = std::str::from_utf8(&output.stdout).ok()?.lines().filter_map(|line| {
        let mut fields = line.split_whitespace();
        Some(Process {pid: fields.next()?.parse().ok()?, parent: fields.next()?.parse().ok()?,
            group: fields.next()?.parse().ok()?, kib: fields.next()?.parse().ok()?})
    });
    Some(rows.collect())
}

#[cfg(any(target_os = "linux", test))]
fn linux_stat(stat: &str, page_kib: u64) -> Option<Process> {
    let (pid, rest) = stat.split_once(" (")?;
    let mut fields = rest.rsplit_once(") ")?.1.split_whitespace();
    let parent = fields.nth(1)?.parse().ok()?;
    let group = fields.next()?.parse().ok()?;
    let pages = fields.nth(18)?.parse::<u64>().ok()?;
    Some(Process {pid: pid.parse().ok()?, parent, group, kib: pages.checked_mul(page_kib)?})
}

#[cfg(target_os = "linux")]
fn processes() -> Option<Vec<Process>> {
    use std::fs;
    let page_kib = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()? / 1024;
    let rows = fs::read_dir("/proc").ok()?.filter_map(|entry| {
        let entry = entry.ok()?;
        entry.file_name().to_str()?.parse::<u32>().ok()?;
        linux_stat(&String::from_utf8_lossy(&fs::read(entry.path().join("stat")).ok()?), page_kib)
    });
    Some(rows.collect())
}

fn cgroup_free(max: u64, current: u64, stat: &str) -> u64 {
    let inactive = stat.lines().find_map(|line| line.strip_prefix("inactive_file ")?.trim().parse().ok()).unwrap_or(0);
    max.saturating_sub(current.saturating_sub(inactive))
}

#[derive(Clone, Copy)]
struct Sample {
    free: u64,
    percent: u64,
    high: bool,
    low: bool,
}

impl Sample {
    fn include(&mut self, group: Self) {
        self.free = self.free.min(group.free);
        self.percent = self.percent.max(group.percent);
        self.high |= group.high;
        self.low &= group.low;
    }

    fn new(limit: u64, free: u64) -> Self {
        let remaining = u128::from(free) * 5;
        let percent = (u128::from(limit.saturating_sub(free)) * 100 / u128::from(limit.max(1))) as u64;
        Self { free, percent, high: remaining <= u128::from(limit), low: remaining > 2 * u128::from(limit) }
    }
}

fn group_sample(path: &Path) -> Option<Sample> {
    let read = |file: &str| std::fs::read_to_string(path.join(file)).ok();
    let max = read("memory.max")?.trim().parse().ok()?;
    let current = read("memory.current")?.trim().parse().ok()?;
    Some(Sample::new(max, cgroup_free(max, current, &read("memory.stat").unwrap_or_default())))
}

fn headroom(root: u32, limit: u64, rows: &[Process]) -> Option<Sample> {
    let rss = tree_bytes(root, rows.iter().map(|row| (row.pid, row.parent, row.kib)))?;
    let free = Sample::new(limit, limit.saturating_sub(rss));
    #[cfg(not(target_os = "linux"))]
    return Some(free);
    #[cfg(target_os = "linux")]
    linux_free(free)
}

#[cfg(target_os = "linux")]
fn linux_free(mut sample: Sample) -> Option<Sample> {
    use std::fs;
    let info = fs::read_to_string("/proc/meminfo").ok()?;
    let available = info.lines().find_map(|line| line.strip_prefix("MemAvailable:"))?
        .split_whitespace().next()?.parse::<u64>().ok()?;
    sample.free = sample.free.min(available.checked_mul(1024)?);
    let base = Path::new("/sys/fs/cgroup");
    let relative = fs::read_to_string("/proc/self/cgroup").ok().and_then(|raw|
        raw.lines().find_map(|line| line.strip_prefix("0::/").map(PathBuf::from)))
        .filter(|path| path.components().all(|part| matches!(part, std::path::Component::Normal(_))))
        .unwrap_or_default();
    let current_group = base.join(relative);
    for group in current_group.ancestors().take_while(|path| path.starts_with(base)) {
        let Ok(max) = fs::read_to_string(group.join("memory.max")) else { continue };
        if max.trim() == "max" { continue; }
        sample.include(group_sample(group)?);
    }
    Some(sample)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn processes() -> Option<Vec<Process>> { None }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pressure_only_targets_tracked_jobs_and_prefers_safe_recycling() {
        let directory = std::env::temp_dir().join(format!("memory-watch-{}-{}", std::process::id(), crate::now()));
        std::fs::create_dir(&directory).unwrap();
        let budget = Budget { directory: directory.clone(), limit: 4096 * MIB, bash_limit: 0, root: 7, pool: None };
        let rows = [
            Process {pid: 7, parent: 1, group: 7, kib: 2048 * 1024},
            Process {pid: 8, parent: 7, group: 7, kib: 900 * 1024},
            Process {pid: 9, parent: 7, group: 7, kib: 600 * 1024},
            Process {pid: 10, parent: 7, group: 10, kib: 40 * 1024},
        ];
        let decide = |free: u64| budget.decide(&mut Monitor::default(), Some(Sample::new(budget.limit, free * MIB)),
            &rows, [10].into_iter(), [(8, true), (9, false)].into_iter());
        let soft = decide(700);
        assert!(soft.fast);
        assert_eq!(soft.retire, HashSet::from([8, 9]));
        assert_eq!(soft.kill, None);
        assert_eq!(decide(350).kill, None);
        let critical = decide(100);
        assert_eq!(critical.kill, Some(9));
        assert!(critical.bash.is_empty());
        assert_eq!(decide(100).kill, None);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cgroup_pressure_and_growth_can_override_tree_headroom() {
        let mut sample = Sample::new(4096 * MIB, 3000 * MIB);
        sample.include(Sample::new(1024 * MIB, 100 * MIB));
        assert!(sample.high && !sample.low);
        assert_eq!(sample.percent, 90);
        let mut monitor = Monitor { previous: Some((Instant::now() - Duration::from_millis(500), 300 * MIB)) };
        assert!(monitor.urgent(sample.free));
        assert!(!monitor.urgent(sample.free));
    }

    #[test]
    fn counts_nested_commands_but_not_unrelated_processes() {
        let rows = [(4, 3, 5), (2, 1, 10), (3, 2, 20), (5, 1, 100)];
        assert_eq!(tree_bytes(2, rows.into_iter()), Some(35 * 1024));
        assert_eq!(tree_bytes(6, rows.into_iter()), None);
    }

    #[test]
    fn counts_group_and_nested_sessions_once_including_reparented_members() {
        let rows = [
            Process {pid: 10, parent: 1, group: 10, kib: 10},
            Process {pid: 11, parent: 10, group: 10, kib: 20},
            Process {pid: 12, parent: 11, group: 12, kib: 30},
            Process {pid: 13, parent: 1, group: 10, kib: 40},
            Process {pid: 14, parent: 1, group: 14, kib: 50},
        ];
        assert_eq!(group_bytes(10, &rows), 100 * 1024);
    }

    #[test]
    fn parses_linux_process_names_and_rss_pages() {
        let stat = format!("87 (shell name) here) S 2 87 {} 1234 99", "0 ".repeat(18));
        let row = linux_stat(&stat, 4).unwrap();
        assert_eq!((row.pid, row.parent, row.group, row.kib), (87, 2, 87, 4936));
    }

    #[test]
    fn cgroup_only_credits_inactive_file_once() {
        assert_eq!(cgroup_free(4096, 3900, "file 3200\ninactive_file 3000\nshmem 200\n"), 3196);
        assert_eq!(cgroup_free(4096, 3900, "file 3200\n"), 196);
        assert_eq!(cgroup_free(4096, 4200, ""), 0);
    }

    #[test]
    fn pressure_is_shared_and_resumes_only_below_sixty_percent() {
        let directory = std::env::temp_dir().join(format!("memory-gate-{}-{}", std::process::id(), crate::now()));
        std::fs::create_dir(&directory).unwrap();
        let host = || Budget { directory: directory.clone(), limit: 100, bash_limit: 0, root: 1, pool: None };
        for (used, blocked) in [(79, false), (80, true), (70, true), (60, true), (59, false), (75, false)] {
            assert_eq!(host().update_gate(Sample::new(100, 100 - used)), Some(blocked));
        }
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn shared_reservations_release_even_when_sampling_fails() {
        let directory = std::env::temp_dir().join(format!("memory-test-{}-{}", std::process::id(), crate::now()));
        std::fs::create_dir(&directory).unwrap();
        let budget = Budget { directory: directory.clone(), limit: 4096 * MIB, bash_limit: 0, root: 1, pool: None };
        assert!(budget.claim_pressure_action(SAMPLE_INTERVAL));
        assert!(!budget.claim_pressure_action(SAMPLE_INTERVAL));
        let first = budget.reserve(WORKER, || Some(MARGIN + WORKER)).unwrap();
        let second = budget.reserve(BASH, || Some(MARGIN + WORKER + BASH)).unwrap();
        drop(first);
        assert!(budget.reserve(BASH, || Some(MARGIN + 2 * BASH - 1)).is_none());
        drop(second);
        assert!(budget.reserve(BASH, || None).is_none());
        let mut live = Vec::new();
        for _ in 0..32 {
            let file = budget.reserve(BASH, || Some(MARGIN + BASH)).unwrap();
            let mut permit = Permit(Some((file, Instant::now())));
            permit.expire();
            live.push(permit);
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
}
