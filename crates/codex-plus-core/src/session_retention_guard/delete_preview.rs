//! 被占用会话的只读核验。永久删除只能由当前本机的原生客户端发起。
use std::{collections::BTreeMap, path::Path};
use anyhow::{Context, ensure};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use super::SessionWriterLocks;

pub(crate) fn inspect(home: &Path, id: &str) -> anyhow::Result<Value> {
    ensure!(uuid::Uuid::parse_str(id)?.to_string() == id, "会话标识无效");
    let mut locks = SessionWriterLocks::acquire(home)?;
    ensure!(locks.delete_target_busy(id)?, "目标写锁已释放，请重新使用可撤销删除");
    let paths = crate::codex_sqlite::session_db_paths_for_selection(home)?;
    let managed = crate::codex_sqlite::writable_session_db_paths_for_candidates(home, &paths);
    let mut owners = BTreeMap::new();
    let mut edges = BTreeMap::<String, Vec<String>>::new();
    for path in &paths {
        if !path.try_exists()? { continue; }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
        db.busy_timeout(std::time::Duration::from_millis(250))?;
        let has = |name: &str| db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [name], |row| row.get::<_, bool>(0));
        if !has("threads")? { continue; }
        // 只读取标识和父子关系，不读标题、正文或账号。
        let mut list = db.prepare("SELECT id FROM threads")?;
        for item in list.query_map([], |r| r.get::<_, String>(0))? {
            let item = item?;
            owners.entry(item.strip_prefix("local:").unwrap_or(&item).to_owned())
                .or_insert_with(Vec::new).push(path);
        }
        if has("thread_spawn_edges")? {
            let mut query = db.prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")?;
            for edge in query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
                let (parent, child) = edge?;
                // 历史边和 threads.id 可能分别使用 local: 前缀，必须统一后再遍历整棵树。
                let parent = parent.strip_prefix("local:").unwrap_or(&parent);
                let child = child.strip_prefix("local:").unwrap_or(&child);
                edges.entry(parent.to_owned()).or_default().push(child.to_owned());
            }
        }
    }
    let owner = |thread: &str| -> anyhow::Result<_> {
        let paths = owners.get(thread).context("本机库中找不到目标会话或子任务")?;
        ensure!(paths.len() == 1 && managed.contains(paths[0]), "会话归属存在歧义，未删除");
        Ok(paths[0])
    };
    let db = owner(id)?;
    let mut pending = vec![id.to_owned()];
    let mut affected = std::collections::BTreeSet::new();
    while let Some(thread) = pending.pop() {
        ensure!(affected.insert(thread.clone()), "子任务关系重复，未删除");
        ensure!(uuid::Uuid::parse_str(&thread)?.to_string() == thread && owner(&thread)? == db,
            "子任务不在同一本机数据库，未删除");
        ensure!(affected.len() <= 256, "子任务过多，无法逐项确认");
        if let Some(children) = edges.get(&thread) { pending.extend(children.iter().cloned()); }
    }
    affected.remove(id);
    let identity = crate::codex_sqlite::opened_file_identity(&std::fs::File::open(db)?)?;
    Ok(json!({"session_id": id, "host_id": "local", "children": affected, "database": format!("{}-{}",identity.0,identity.1)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};

    #[test]
    fn preview_requires_a_contended_target_and_unique_owner_and_returns_every_descendant() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let dir = home.join("thread-writer-locks");
        fs::create_dir(&dir).unwrap();
        File::create(dir.join(".coordination.lock")).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let child = uuid::Uuid::new_v4().to_string();
        let grandchild = uuid::Uuid::new_v4().to_string();
        let db = Connection::open(home.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY);
            CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);").unwrap();
        for thread in [&id, &child, &grandchild] {
            db.execute("INSERT INTO threads VALUES (?1)", [thread]).unwrap();
        }
        db.execute("INSERT INTO thread_spawn_edges VALUES (?1, ?2), (?2, ?3)", [&id, &child, &grandchild]).unwrap();
        let target = File::create(dir.join(format!("{id}.lock"))).unwrap();
        assert!(inspect(home, &id).is_err());
        target.try_lock().unwrap();
        let preview = inspect(home, &id).unwrap();
        assert_eq!(preview["children"].as_array().unwrap().len(), 2);
        assert_eq!(preview["session_id"], id);
        // 父、子两端混用带前缀和裸 UUID 时，预览不能漏掉任何一级子任务。
        db.execute("UPDATE thread_spawn_edges SET parent_thread_id='local:' || parent_thread_id,
            child_thread_id='local:' || child_thread_id WHERE parent_thread_id=?1", [&id]).unwrap();
        assert_eq!(inspect(home, &id).unwrap(), preview);
        db.execute("INSERT INTO thread_spawn_edges VALUES (?1, ?2)", [&id, &child]).unwrap();
        assert!(inspect(home, &id).is_err());
        db.execute("DELETE FROM thread_spawn_edges WHERE parent_thread_id=?1", [&id]).unwrap();
        fs::create_dir(home.join("sqlite")).unwrap();
        let other = Connection::open(home.join("sqlite/state_5.sqlite")).unwrap();
        other.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY)").unwrap();
        other.execute("INSERT INTO threads VALUES (?1)", [&child]).unwrap();
        assert!(inspect(home, &id).is_err());
        assert_eq!(db.query_row("SELECT COUNT(*) FROM threads", [], |r| r.get::<_, i32>(0)).unwrap(), 3);
    }
}
