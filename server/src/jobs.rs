use crate::{Error, Result, config::Config, scan::Input};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use std::sync::MutexGuard;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Lock, recovering the inner value if a previous holder panicked and
/// poisoned the mutex. A poisoned registry lock must not wedge every later request.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
#[derive(Clone, Serialize)]
pub struct Stage {
    pub name: &'static str,
    pub state: &'static str,
    pub ms: u64,
}
#[derive(Clone, Serialize)]
pub struct Job {
    pub id: String,
    pub state: &'static str,
    pub stages: Vec<Stage>,
    pub progress: serde_json::Value,
    pub inputs: Vec<Input>,
    pub error: Option<serde_json::Value>,
    #[serde(skip)]
    pub owner: String,
    #[serde(skip)]
    pub created: Option<Instant>,
}
/// One `GET /v1/builds` row: the exact `Job` wire shape (flattened, so status
/// consumers see no second schema to track) with `ageSecs` layered on top.
/// `None` age stays `null` rather than inventing a zero for unknown creation.
#[derive(Serialize)]
pub struct Listed {
    #[serde(flatten)]
    pub job: Job,
    #[serde(rename = "ageSecs")]
    pub age_secs: Option<u64>,
}
pub struct Rate {
    pub active: usize,
    pub times: VecDeque<Instant>,
}
pub const INCIDENT_TTL_SECS: u64 = 2700;
pub const INCIDENT_MAX_ENTRIES: usize = 500;

#[derive(Clone, Debug, Serialize)]
pub struct Incident {
    pub id: String,
    pub kind: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: chrono::DateTime<chrono::Utc>,
    #[serde(rename = "expiresAt")]
    pub expires_at: chrono::DateTime<chrono::Utc>,
    #[serde(skip)]
    pub created: Instant,
}
pub struct State {
    pub config: Config,
    pub jobs: Mutex<HashMap<String, Job>>,
    pub rates: Mutex<HashMap<String, Rate>>,
    pub builds: Arc<Semaphore>,
    /// Prevent TTL/prune racing an upload or a bundle stream.
    pub leases: Mutex<HashMap<String, usize>>,
    pub incidents: Arc<Mutex<Vec<Incident>>>,
}
pub struct Lease {
    state: Arc<State>,
    id: String,
    _file: std::fs::File,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut l = lock(&self.state.leases);
        if let Some(n) = l.get_mut(&self.id) {
            *n -= 1;
            if *n == 0 {
                l.remove(&self.id);
            }
        }
    }
}
pub struct Upload {
    state: Arc<State>,
    key: String,
}
impl Drop for Upload {
    fn drop(&mut self) {
        if let Some(r) = lock(&self.state.rates).get_mut(&self.key) {
            r.active -= 1;
        }
    }
}
impl State {
    pub fn new(config: Config) -> Arc<Self> {
        Arc::new(Self {
            builds: Arc::new(Semaphore::new(config.max_concurrent_builds)),
            config,
            jobs: Mutex::new(HashMap::new()),
            rates: Mutex::new(HashMap::new()),
            leases: Mutex::new(HashMap::new()),
            incidents: Arc::new(Mutex::new(Vec::new())),
        })
    }
    fn prune_incidents(incidents: &mut Vec<Incident>, now: Instant) {
        let ttl = Duration::from_secs(INCIDENT_TTL_SECS);
        incidents.retain(|inc| now.saturating_duration_since(inc.created) < ttl);
    }
    pub fn add_incident(
        &self,
        kind: String,
        lat: f64,
        lon: f64,
        note: Option<String>,
    ) -> Vec<Incident> {
        let now = Instant::now();
        let utc_now = chrono::Utc::now();
        let incident = Incident {
            id: crate::auth::random_id("inc_"),
            kind,
            lat,
            lon,
            note,
            created_at: utc_now,
            expires_at: utc_now + chrono::Duration::seconds(INCIDENT_TTL_SECS as i64),
            created: now,
        };
        let mut list = lock(&self.incidents);
        Self::prune_incidents(&mut list, now);
        if list.len() >= INCIDENT_MAX_ENTRIES {
            let excess = list.len() + 1 - INCIDENT_MAX_ENTRIES;
            list.drain(..excess);
        }
        list.push(incident);
        list.iter().rev().cloned().collect()
    }
    pub fn list_incidents(&self, bbox: Option<[f64; 4]>) -> Vec<Incident> {
        let now = Instant::now();
        let mut list = lock(&self.incidents);
        Self::prune_incidents(&mut list, now);
        list.iter()
            .rev()
            .filter(|inc| {
                bbox.is_none_or(|[w, s, e, n]| {
                    inc.lon >= w && inc.lon <= e && inc.lat >= s && inc.lat <= n
                })
            })
            .cloned()
            .collect()
    }
    pub fn dir(&self, id: &str) -> PathBuf {
        self.config.data_dir.join("builds").join(id)
    }
    pub fn lease(self: &Arc<Self>, id: &str) -> Result<Lease> {
        let mut leases = lock(&self.leases);
        let file = build_lock(&self.config, id)?;
        fs2::FileExt::lock_shared(&file)?;
        *leases.entry(id.into()).or_default() += 1;
        Ok(Lease {
            state: self.clone(),
            id: id.into(),
            _file: file,
        })
    }
    pub fn upload(self: &Arc<Self>, key: &str) -> Result<Upload> {
        let mut rates = lock(&self.rates);
        let now = Instant::now();
        let r = rates.entry(key.into()).or_insert(Rate {
            active: 0,
            times: VecDeque::new(),
        });
        while r
            .times
            .front()
            .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(3600))
        {
            r.times.pop_front();
        }
        if r.active >= self.config.concurrent_uploads
            || r.times.len() >= self.config.uploads_per_hour
        {
            return Err(Error::new(
                "rate_limited",
                "Upload limit reached; try again later",
            ));
        }
        r.active += 1;
        r.times.push_back(now);
        Ok(Upload {
            state: self.clone(),
            key: key.into(),
        })
    }
    pub fn get(&self, id: &str, owner: &str) -> Result<Job> {
        lock(&self.jobs)
            .get(id)
            .filter(|j| j.owner == owner && self.dir(id).is_dir())
            .cloned()
            .ok_or_else(|| Error::new("not_found", "Build not found"))
    }
    /// Browse listing behind `GET /v1/builds`: the same serialised record the
    /// status endpoint shows, plus `ageSecs` measured at listing time. Newest
    /// first so a UI can render the latest build unsorted, and jobs without a
    /// `created` stamp sort last instead of panicking or jumping the queue.
    /// In-memory like everything else here: a restart forgets jobs and a CLI
    /// prune empties their rows, which is why `State::get`'s visibility rules
    /// (owning key, surviving build dir) apply unchanged.
    pub fn list(&self, owner: &str) -> Vec<Listed> {
        let mut jobs: Vec<Job> = lock(&self.jobs)
            .values()
            .filter(|j| j.owner == owner && self.dir(&j.id).is_dir())
            .cloned()
            .collect();
        jobs.sort_by_key(|j| std::cmp::Reverse(j.created));
        jobs.into_iter()
            .map(|job| Listed {
                age_secs: job.created.map(|t| t.elapsed().as_secs()),
                job,
            })
            .collect()
    }
    pub fn update(&self, id: &str, f: impl FnOnce(&mut Job)) {
        if let Some(j) = lock(&self.jobs).get_mut(id) {
            f(j);
            // Diagnostic snapshot for the CLI only, never used to restore jobs.
            if let Ok(bytes) = serde_json::to_vec(j) {
                let path = self.dir(id).join("job.json.tmp");
                if std::fs::write(&path, bytes).is_ok() {
                    let _ = std::fs::rename(path, self.dir(id).join("job.json"));
                }
            }
        }
    }
    pub async fn queue(
        self: &Arc<Self>,
        job: Job,
        options: crate::pipeline::Options,
        paths: Vec<PathBuf>,
    ) -> Result<()> {
        let id = job.id.clone();
        lock(&self.jobs).insert(id.clone(), job);
        let state = self.clone();
        let lease = self.lease(&id)?;
        tokio::spawn(async move {
            let permit: OwnedSemaphorePermit = state.builds.clone().acquire_owned().await.unwrap();
            state.update(&id, |j| j.state = "running");
            let s = state.clone();
            let build_id = id.clone();
            let r = tokio::task::spawn_blocking(move || {
                crate::pipeline::run(&s, &build_id, options, paths)
            })
            .await;
            match r {
                Ok(Ok(())) => state.update(&id, |j| j.state = "done"),
                other => {
                    let e = match other {
                        Ok(Err(e)) => e,
                        Err(e) => Error::new("internal", e.to_string()),
                        _ => unreachable!(),
                    };
                    state.update(&id,|j|{j.state="failed";for stage in &mut j.stages {if stage.state=="running" {stage.state="failed";}} j.error=Some(serde_json::json!({"code":e.code,"message":e.message,"detail":e.detail}));});
                }
            }
            // Raw uploads and temporary C++ outputs have no reason to survive a build.
            let _ = std::fs::remove_dir_all(state.dir(&id).join("inputs"));
            let _ = std::fs::remove_dir_all(state.dir(&id).join("tiles"));
            drop(permit);
            drop(lease);
        });
        Ok(())
    }
    pub fn sweep(&self) -> Result<()> {
        // Collect expired build dirs under the locks, then delete them after
        // dropping both: `remove_dir_all` on a big build dir can take seconds,
        // and holding the registry locks across it stalls every request.
        let expired_paths: Vec<PathBuf> = {
            let leases = lock(&self.leases);
            let mut jobs = lock(&self.jobs);
            // CLI pruning is deliberately independent of this process. Forget its
            // deleted snapshots too, rather than leaking registry rows until restart.
            jobs.retain(|id, _| leases.contains_key(id) || self.dir(id).is_dir());
            let mut out = Vec::new();
            for entry in std::fs::read_dir(self.config.data_dir.join("builds"))? {
                let entry = entry?;
                if !entry.file_type()?.is_dir() {
                    continue;
                }
                let id = entry.file_name().to_string_lossy().to_string();
                if leases.contains_key(&id) {
                    continue;
                }
                let expired = jobs
                    .get(&id)
                    .and_then(|j| j.created)
                    .map(|t| t.elapsed().as_secs() > self.config.job_ttl_secs)
                    .unwrap_or(
                        entry
                            .metadata()?
                            .modified()?
                            .elapsed()
                            .unwrap_or_default()
                            .as_secs()
                            > self.config.job_ttl_secs,
                    );
                if expired {
                    let file = build_lock(&self.config, &id)?;
                    if fs2::FileExt::try_lock_exclusive(&file).is_ok() {
                        jobs.remove(&id);
                        out.push(entry.path());
                    }
                }
            }
            out
        };
        for path in &expired_paths {
            std::fs::remove_dir_all(path)?;
        }
        Ok(())
    }
}
pub fn build_lock(c: &Config, id: &str) -> Result<std::fs::File> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(Error::new("not_found", "Build not found"));
    }
    let dir = c.data_dir.join("locks");
    std::fs::create_dir_all(&dir)?;
    Ok(std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(id))?)
}
pub fn stages() -> Vec<Stage> {
    [
        "scan",
        "valhalla",
        "pack",
        "gazetteer",
        "tiles",
        "pmtiles",
        "manifest",
    ]
    .into_iter()
    .map(|name| Stage {
        name,
        state: "pending",
        ms: 0,
    })
    .collect()
}
