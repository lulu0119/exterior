use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, watch, RwLock};
use tokio::task::JoinHandle;

use crate::auth::now_ms;
use crate::daemon::{run_daemon, DaemonOptions, DaemonOutcome};
use crate::storage::{AccountTarget, DaemonState, DaemonStatus, ExteriorPaths};

const ELSEWHERE_RETRY: Duration = Duration::from_secs(15);
const STOP_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RelayPhase { Running, Restarting, SignInRequired, Elsewhere, Stopped }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayView {
    pub relay_url: String,
    pub account: String,
    pub phase: RelayPhase,
    pub state: Option<DaemonState>,
    pub error: Option<String>,
    pub retry_at: Option<u64>,
}

struct SupervisedEntry {
    view: RelayView,
    generation: u64,
    failures: u32,
    cancel_tx: Option<watch::Sender<bool>>,
    handle: Option<JoinHandle<()>>,
}

impl SupervisedEntry {
    fn reset(&mut self, phase: RelayPhase) -> (Option<watch::Sender<bool>>, Option<JoinHandle<()>>) {
        self.generation = self.generation.saturating_add(1);
        self.view.phase = phase;
        self.view.error = None;
        self.view.retry_at = None;
        (self.cancel_tx.take(), self.handle.take())
    }
}

pub struct Supervisor {
    paths: ExteriorPaths,
    hostname: String,
    entries: RwLock<HashMap<AccountTarget, SupervisedEntry>>,
    events: broadcast::Sender<Vec<RelayView>>,
    on_log: Arc<dyn Fn(&str, &str) + Send + Sync>,
}

async fn finish_handle(cancel_tx: Option<watch::Sender<bool>>, handle: Option<JoinHandle<()>>) {
    if let Some(tx) = cancel_tx { let _ = tx.send(true); }
    if let Some(h) = handle { let _ = tokio::time::timeout(STOP_GRACE, h).await; }
}

impl Supervisor {
    pub fn new(paths: ExteriorPaths, hostname: String, on_log: Arc<dyn Fn(&str, &str) + Send + Sync>) -> Arc<Self> {
        let (events, _) = broadcast::channel(64);
        Arc::new(Self { paths, hostname, entries: RwLock::new(HashMap::new()), events, on_log })
    }

    pub fn paths(&self) -> &ExteriorPaths { &self.paths }
    pub fn subscribe(&self) -> broadcast::Receiver<Vec<RelayView>> { self.events.subscribe() }

    pub async fn views(&self) -> Vec<RelayView> {
        let mut views: Vec<RelayView> = self.entries.read().await.values().map(|e| e.view.clone()).collect();
        views.sort_by(|a, b| a.relay_url.cmp(&b.relay_url).then_with(|| a.account.cmp(&b.account)));
        views
    }

    async fn broadcast(&self) { let _ = self.events.send(self.views().await); }

    pub async fn reconcile(self: &Arc<Self>) -> Result<(), String> {
        let active: Vec<AccountTarget> = self.paths.read_sign_ins().map_err(|e| e.to_string())?.iter().map(crate::storage::SignIn::target).collect();
        let known: Vec<AccountTarget> = self.entries.read().await.keys().cloned().collect();
        for target in known {
            if !active.contains(&target) { self.stop(&target, true).await; }
        }
        for target in active {
            let phase = self.entries.read().await.get(&target).map(|e| e.view.phase);
            if matches!(phase, None | Some(RelayPhase::SignInRequired)) { self.start(target).await; }
        }
        self.broadcast().await;
        Ok(())
    }

    pub async fn start(self: &Arc<Self>, target: AccountTarget) {
        let (generation, prev) = {
            let mut guard = self.entries.write().await;
            let entry = guard.entry(target.clone()).or_insert_with(|| SupervisedEntry {
                view: RelayView { relay_url: target.relay_url.clone(), account: target.account.clone(), phase: RelayPhase::Running, state: None, error: None, retry_at: None },
                generation: 0, failures: 0, cancel_tx: None, handle: None,
            });
            entry.failures = 0;
            let prev = entry.reset(RelayPhase::Running);
            (entry.generation, prev)
        };
        finish_handle(prev.0, prev.1).await;

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (sup, tgt) = (Arc::clone(self), target.clone());
        let handle = tokio::spawn(async move { sup.run_supervised(tgt, generation, cancel_rx).await });
        if let Some(entry) = self.entries.write().await.get_mut(&target).filter(|e| e.generation == generation) {
            entry.cancel_tx = Some(cancel_tx);
            entry.handle = Some(handle);
        }
        self.broadcast().await;
    }

    async fn run_supervised(self: Arc<Self>, target: AccountTarget, generation: u64, mut cancel_rx: watch::Receiver<bool>) {
        while !*cancel_rx.borrow() {
            {
                let mut guard = self.entries.write().await;
                let Some(entry) = guard.get_mut(&target).filter(|e| e.generation == generation) else { break };
                entry.view.phase = RelayPhase::Running;
                entry.view.error = None;
                entry.view.retry_at = None;
            }
            self.broadcast().await;

            let (sup_s, tgt_s) = (Arc::clone(&self), target.clone());
            let on_state = Arc::new(move |state: DaemonState| {
                let (sup, tgt) = (Arc::clone(&sup_s), tgt_s.clone());
                tokio::spawn(async move {
                    let updated = sup.entries.write().await.get_mut(&tgt).filter(|e| e.generation == generation).map(|e| {
                        if state.status == DaemonStatus::Connected { e.failures = 0; }
                        e.view.state = Some(state);
                    }).is_some();
                    if updated { sup.broadcast().await; }
                });
            });
            let (label, sink) = (target.relay_url.clone(), Arc::clone(&self.on_log));
            let outcome = run_daemon(DaemonOptions::new(
                self.paths.clone(), target.clone(), self.hostname.clone(), cancel_rx.clone(), on_state, Arc::new(move |line: &str| (sink)(&label, line)),
            )).await;

            let retry_delay = {
                let mut guard = self.entries.write().await;
                let Some(entry) = guard.get_mut(&target).filter(|e| e.generation == generation) else { break };
                match outcome {
                    DaemonOutcome::Stopped => {
                        entry.view.phase = RelayPhase::Stopped; entry.view.error = None; entry.view.retry_at = None;
                        entry.cancel_tx = None; entry.handle = None; None
                    }
                    DaemonOutcome::LoginRequired(msg) => {
                        entry.view.phase = RelayPhase::SignInRequired; entry.view.error = Some(msg); entry.view.retry_at = None;
                        entry.cancel_tx = None; entry.handle = None; None
                    }
                    DaemonOutcome::AlreadyRunning => {
                        entry.view.phase = RelayPhase::Elsewhere; entry.view.error = None;
                        entry.view.retry_at = Some(now_ms() + ELSEWHERE_RETRY.as_millis() as u64);
                        Some(ELSEWHERE_RETRY)
                    }
                    DaemonOutcome::Failed(msg) => {
                        entry.failures = entry.failures.saturating_add(1);
                        let delay = Duration::from_secs(1u64 << entry.failures.min(5).saturating_sub(1));
                        entry.view.phase = RelayPhase::Restarting; entry.view.error = Some(msg);
                        entry.view.retry_at = Some(now_ms() + delay.as_millis() as u64);
                        Some(delay)
                    }
                }
            };
            self.broadcast().await;
            let Some(delay) = retry_delay else { break };
            let cancelled = tokio::select! {
                _ = tokio::time::sleep(delay) => *cancel_rx.borrow(),
                res = cancel_rx.changed() => res.is_err() || *cancel_rx.borrow(),
            };
            if cancelled { break; }
        }
    }

    pub async fn stop(&self, target: &AccountTarget, forget: bool) {
        let prev = {
            let mut guard = self.entries.write().await;
            let Some(entry) = guard.get_mut(target) else { return };
            let prev = entry.reset(RelayPhase::Stopped);
            if forget { guard.remove(target); }
            prev
        };
        finish_handle(prev.0, prev.1).await;
        self.broadcast().await;
    }

    pub async fn stop_all(&self) {
        let running: Vec<_> = self.entries.write().await.values_mut().map(|e| e.reset(RelayPhase::Stopped)).collect();
        for (tx, _) in &running { if let Some(tx) = tx { let _ = tx.send(true); } }
        for (_, h) in running { finish_handle(None, h).await; }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[tokio::test]
    async fn supervisor_reconciles_empty_sign_ins_cleanly() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::with_file_store_only(dir.path().to_path_buf());
        let supervisor = Supervisor::new(paths, "test-host".into(), Arc::new(|_, _| {}));
        supervisor.reconcile().await.unwrap();
        assert!(supervisor.views().await.is_empty());
        supervisor.stop_all().await;
    }
}
