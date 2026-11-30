//! Writing history off the statement path. Sessions send messages to one writer task, which stores
//! them in order, so a transaction's end always lands after its entries. Recording never blocks or
//! fails a statement: a failed write only goes to the log file.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::sync::{mpsc, oneshot};

use super::{HistoryRepo, NewEntry, TxnState};

/// Names a recorded entry before the writer has stored it, for updating its row count later.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct RunToken(u64);

/// Entries whose row count may still change (reads with rows left to fetch) that the writer
/// remembers; older ones are forgotten.
const PENDING_LIMIT: usize = 256;

enum Message {
    Insert(RunToken, Box<NewEntry>),
    SetRows(RunToken, u64),
    EndTransaction(String, TxnState),
    Flush(oneshot::Sender<()>),
}

#[derive(Clone)]
pub struct HistoryRecorder {
    messages: mpsc::UnboundedSender<Message>,
    next: Arc<AtomicU64>,
}

impl std::fmt::Debug for HistoryRecorder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HistoryRecorder")
    }
}

impl HistoryRecorder {
    /// Starts the writer task on the current Tokio runtime. `on_written` runs after each change is
    /// stored (the app emits `HistoryChanged` from it).
    pub fn start(repo: HistoryRepo, on_written: impl Fn() + Send + Sync + 'static) -> Self {
        let (messages, receiver) = mpsc::unbounded_channel();
        tokio::spawn(write(repo, receiver, on_written));
        Self {
            messages,
            next: Arc::default(),
        }
    }

    pub fn record(&self, entry: NewEntry) -> RunToken {
        let token = RunToken(self.next.fetch_add(1, Ordering::Relaxed));
        let _ = self.messages.send(Message::Insert(token, Box::new(entry)));
        token
    }

    /// The full row count of a read recorded with `rows_more`.
    pub fn set_rows(&self, token: RunToken, rows: u64) {
        let _ = self.messages.send(Message::SetRows(token, rows));
    }

    pub fn end_transaction(&self, txn_id: String, state: TxnState) {
        let _ = self.messages.send(Message::EndTransaction(txn_id, state));
    }

    /// Waits until everything sent so far is stored.
    pub async fn flush(&self) {
        let (done, wait) = oneshot::channel();
        if self.messages.send(Message::Flush(done)).is_ok() {
            let _ = wait.await;
        }
    }
}

async fn write(
    repo: HistoryRepo,
    mut messages: mpsc::UnboundedReceiver<Message>,
    on_written: impl Fn(),
) {
    let mut pending: HashMap<RunToken, i64> = HashMap::new();
    let mut order: VecDeque<RunToken> = VecDeque::new();

    while let Some(message) = messages.recv().await {
        let result = match message {
            Message::Insert(token, entry) => match repo.insert(&entry).await {
                Ok(id) => {
                    if entry.rows_more {
                        pending.insert(token, id);
                        order.push_back(token);
                        if order.len() > PENDING_LIMIT
                            && let Some(old) = order.pop_front()
                        {
                            pending.remove(&old);
                        }
                    }
                    Ok(())
                }
                Err(e) => Err(e),
            },
            Message::SetRows(token, rows) => match pending.remove(&token) {
                Some(id) => {
                    order.retain(|t| *t != token);
                    repo.set_rows(id, rows).await
                }
                None => continue,
            },
            Message::EndTransaction(txn_id, state) => repo.end_transaction(&txn_id, state).await,
            Message::Flush(done) => {
                let _ = done.send(());
                continue;
            }
        };

        match result {
            Ok(()) => on_written(),
            Err(e) => tracing::warn!("could not write history: {e}"),
        }
    }
}
