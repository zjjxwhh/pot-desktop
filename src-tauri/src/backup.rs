use crate::error::Error;
use dirs::config_dir;
use log::info;
use reqwest_dav::{Auth, ClientBuilder, Depth};
use s3::bucket::Bucket;
use s3::creds::Credentials;
use s3::region::Region;
use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::{fs, io};
use walkdir::WalkDir;
use zip::read::ZipArchive;
use zip::write::SimpleFileOptions;

static ARCHIVE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn config_dir_path() -> Result<std::path::PathBuf, Error> {
    match config_dir() {
        Some(v) => Ok(v.join("com.pot-app.desktop")),
        None => Err(Error::Error("Get Config Dir Error".into())),
    }
}

// 将 config.json / history.db / plugins 打包为 zip 字节
async fn create_archive() -> Result<Vec<u8>, Error> {
    let _guard = ARCHIVE_LOCK.lock().await;
    let config_dir_path = config_dir_path()?;
    let config_path = config_dir_path.join("config.json");
    let database_path = config_dir_path.join("history.db");
    let plugin_path = config_dir_path.join("plugins");

    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("config.json", options)?;
    zip.write(&std::fs::read(&config_path)?)?;
    if database_path.exists() {
        zip.start_file("history.db", options)?;
        let staging = tempfile::tempdir()?;
        let snapshot = staging.path().join("history.db");
        let mut db =
            SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&database_path))
                .await?;
        sqlx::query("VACUUM INTO ?")
            .bind(snapshot.to_string_lossy().as_ref())
            .execute(&mut db)
            .await?;
        zip.write(&std::fs::read(snapshot)?)?;
    }
    if plugin_path.exists() {
        for entry in WalkDir::new(plugin_path) {
            let entry = entry?;
            let path = entry.path();
            let file_name = match path.strip_prefix(&config_dir_path)?.to_str() {
                Some(v) => v,
                None => return Err(Error::Error("Strip Prefix Error".into())),
            };
            if path.is_file() {
                info!("adding file {path:?} as {file_name:?} ...");
                zip.start_file(file_name, options)?;
                zip.write(&std::fs::read(entry.path())?)?;
            }
        }
    }
    let cursor = zip.finish()?;
    Ok(cursor.into_inner())
}

// Import rows through SQLite so the preloaded pool keeps using the same live file.
async fn prepare_history<'a>(
    db: &'a mut SqliteConnection,
    snapshot: &Path,
) -> Result<sqlx::Transaction<'a, sqlx::Sqlite>, Error> {
    let meta = snapshot.symlink_metadata()?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Empty or invalid backup history file",
        )
        .into());
    }
    sqlx::query("PRAGMA trusted_schema = OFF")
        .execute(&mut *db)
        .await?;
    sqlx::query("ATTACH DATABASE ? AS restored")
        .bind(snapshot.to_string_lossy().as_ref())
        .execute(&mut *db)
        .await?;
    let columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('history', 'restored')")
            .fetch_all(&mut *db)
            .await?;
    let has = |name: &str| columns.iter().any(|col| col == name);
    if columns.is_empty() {
        // A cleared legacy database can contain just sqlite_sequence.
        let cleared_legacy: bool = sqlx::query_scalar(
            "SELECT count(*) = 1 AND count(CASE WHEN name = 'sqlite_sequence' THEN 1 END) = 1 FROM restored.sqlite_schema WHERE type = 'table'",
        ).fetch_one(&mut *db).await?;
        if !cleared_legacy {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Missing backup history table",
            )
            .into());
        }
    }
    let mut tx = db.begin().await?;
    sqlx::query("DELETE FROM main.history")
        .execute(&mut *tx)
        .await?;
    if !columns.is_empty() {
        let select = if has("request_id") {
            "SELECT id, request_id, text, source, target, results, timestamp FROM restored.history"
        } else if has("results") {
            "SELECT id, NULL, text, source, target, results, timestamp FROM restored.history"
        } else {
            "SELECT id, NULL, text, source, target, json_object(service, result), timestamp FROM restored.history"
        };
        let insert = format!("INSERT INTO main.history (id, request_id, text, source, target, results, timestamp) {select}");
        sqlx::query(&insert).execute(&mut *tx).await?;
    }
    // Every tab must have a service key and an editable string result.
    let invalid: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM main.history WHERE CASE
            WHEN NOT json_valid(results) THEN 1
            WHEN json_type(results) <> 'object' THEN 1
            ELSE NOT EXISTS (SELECT 1 FROM json_each(results))
                OR EXISTS (SELECT 1 FROM json_each(results) WHERE key = '' OR type <> 'text')
        END)",
    )
    .fetch_one(&mut *tx)
    .await?;
    if invalid {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid service results in backup history",
        )
        .into());
    }
    Ok(tx)
}

enum FileChange {
    CreatedDir(PathBuf),
    CreatedFile(PathBuf),
    Replaced { target: PathBuf, original: PathBuf },
}

fn install_files(
    staging: &Path,
    destination: &Path,
    originals: &Path,
    changes: &mut Vec<FileChange>,
) -> Result<(), Error> {
    for entry in WalkDir::new(staging).sort_by_file_name() {
        let entry = entry?;
        let relative = entry.path().strip_prefix(staging)?;
        if !(relative == Path::new("config.json") || relative.starts_with("plugins")) {
            continue;
        }
        let target = destination.join(relative);
        let existing = match target.symlink_metadata() {
            Ok(meta) => Some(meta),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        if entry.file_type().is_dir() && relative.starts_with("plugins") {
            match existing {
                Some(meta) if meta.is_dir() => (),
                None => {
                    fs::create_dir(&target)?;
                    changes.push(FileChange::CreatedDir(target));
                }
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("Expected directory at {}", target.display()),
                    )
                    .into())
                }
            }
            continue;
        }
        if !entry.file_type().is_file() || existing.as_ref().is_some_and(|meta| !meta.is_file()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Expected regular file at {}", target.display()),
            )
            .into());
        }
        if existing.is_some() {
            let original = originals.join(changes.len().to_string());
            fs::rename(&target, &original)?;
            changes.push(FileChange::Replaced {
                target: target.clone(),
                original,
            });
            fs::rename(entry.path(), &target)?;
        } else {
            fs::rename(entry.path(), &target)?;
            changes.push(FileChange::CreatedFile(target));
        }
    }
    Ok(())
}

fn undo_files(changes: Vec<FileChange>) -> io::Result<()> {
    let mut first_error = None;
    for change in changes.into_iter().rev() {
        let result = match change {
            FileChange::CreatedDir(path) => fs::remove_dir(path),
            FileChange::CreatedFile(path) => fs::remove_file(path),
            FileChange::Replaced { target, original } => fs::rename(original, target),
        };
        if let Err(error) = result {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

async fn restore_archive(zip_bytes: &[u8]) -> Result<(), Error> {
    let _guard = ARCHIVE_LOCK.lock().await;
    let destination = config_dir_path()?;
    restore_into(zip_bytes, &destination).await
}

async fn restore_into(zip_bytes: &[u8], destination: &Path) -> Result<(), Error> {
    let staging = tempfile::tempdir_in(destination)?;
    let originals = tempfile::tempdir_in(destination)?;
    ZipArchive::new(Cursor::new(zip_bytes))?.extract(staging.path())?;
    let snapshot = staging.path().join("history.db");
    let mut db;
    let history = match snapshot.symlink_metadata() {
        Ok(_) => {
            db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new().filename(destination.join("history.db")),
            )
            .await?;
            Some(prepare_history(&mut db, &snapshot).await?)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let mut changes = Vec::new();
    if let Err(error) = install_files(staging.path(), destination, originals.path(), &mut changes) {
        return Err(rollback_restore(error, originals, changes));
    }
    if let Some(tx) = history {
        if let Err(error) = tx.commit().await {
            return Err(rollback_restore(error.into(), originals, changes));
        }
    }
    Ok(())
}

fn rollback_restore(error: Error, originals: tempfile::TempDir, changes: Vec<FileChange>) -> Error {
    if let Err(rollback) = undo_files(changes) {
        let saved = originals.keep();
        return io::Error::other(format!(
            "{error}; file rollback failed: {rollback}; originals: {}",
            saved.display()
        ))
        .into();
    }
    error
}

#[tauri::command(async)]
pub async fn webdav(
    operate: &str,
    url: String,
    username: String,
    password: String,
    name: Option<String>,
) -> Result<String, Error> {
    // build a client
    let client = ClientBuilder::new()
        .set_host(url.clone())
        .set_auth(Auth::Basic(username.clone(), password.clone()))
        .build()?;
    client.mkcol("/pot-app").await.unwrap_or_default();
    let client = ClientBuilder::new()
        .set_host(format!("{}/pot-app", url.trim_end_matches("/")))
        .set_auth(Auth::Basic(username, password))
        .build()?;
    match operate {
        "list" => {
            let res = client.list("/", Depth::Number(1)).await?;
            let result = serde_json::to_string(&res)?;
            Ok(result)
        }
        "get" => {
            let res = client.get(&format!("/{}", name.unwrap())).await?;
            let data = res.bytes().await?;
            restore_archive(&data).await?;
            Ok("".to_string())
        }
        "put" => {
            let bytes = create_archive().await?;
            match client.put(&format!("/{}", name.unwrap()), bytes).await {
                Ok(()) => return Ok("".to_string()),
                Err(e) => {
                    return Err(Error::Error(format!("WebDav Put Error: {}", e).into()));
                }
            }
        }

        "delete" => match client.delete(&format!("/{}", name.unwrap())).await {
            Ok(()) => return Ok("".to_string()),
            Err(e) => {
                return Err(Error::Error(format!("WebDav Delete Error: {}", e).into()));
            }
        },
        _ => {
            return Err(Error::Error(
                format!("WebDav Operate Error: {}", operate).into(),
            ));
        }
    }
}

#[tauri::command(async)]
pub async fn local(operate: &str, path: String) -> Result<String, Error> {
    match operate {
        "put" => {
            let bytes = create_archive().await?;
            std::fs::write(&path, bytes)?;
            Ok("".to_string())
        }
        "get" => {
            let data = std::fs::read(&path)?;
            restore_archive(&data).await?;
            Ok("".to_string())
        }
        _ => {
            return Err(Error::Error(
                format!("Local Operate Error: {}", operate).into(),
            ));
        }
    }
}

#[tauri::command(async)]
pub async fn s3(
    operate: &str,
    endpoint: String,
    region: String,
    bucket: String,
    access_key: String,
    secret_key: String,
    path_style: bool,
    name: Option<String>,
) -> Result<String, Error> {
    let region = Region::Custom {
        region,
        endpoint: endpoint.trim_end_matches('/').to_string(),
    };
    let credentials = Credentials::new(Some(&access_key), Some(&secret_key), None, None, None)
        .map_err(|e| Error::Error(Box::new(e) as Box<dyn std::error::Error>))?;
    let bucket = Bucket::new(&bucket, region, credentials)?;
    let bucket = if path_style {
        bucket.with_path_style()
    } else {
        bucket
    };
    match operate {
        "list" => {
            let results = bucket.list(String::new(), None).await?;
            let mut keys = Vec::new();
            for result in results {
                for obj in result.contents {
                    keys.push(obj.key);
                }
            }
            Ok(serde_json::to_string(&keys)?)
        }
        "get" => {
            let name = name.unwrap_or_default();
            let res = bucket.get_object(format!("/{name}")).await?;
            let data = res.to_vec();
            restore_archive(&data).await?;
            Ok("".to_string())
        }
        "put" => {
            let name = name.unwrap_or_default();
            let bytes = create_archive().await?;
            bucket.put_object(format!("/{name}"), &bytes).await?;
            Ok("".to_string())
        }
        "delete" => {
            let name = name.unwrap_or_default();
            bucket.delete_object(format!("/{name}")).await?;
            Ok("".to_string())
        }
        _ => {
            return Err(Error::Error(
                format!("S3 Operate Error: {}", operate).into(),
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn restore_history(live: &Path, snapshot: &Path) -> Result<(), Error> {
        let mut db =
            SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(live)).await?;
        prepare_history(&mut db, snapshot).await?.commit().await?;
        Ok(())
    }

    #[test]
    fn restore_history_with_open_connection() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let live = dir.path().join("live.db");
            let snapshot = dir.path().join("backup.db");
            let connect = |path| {
                SqliteConnectOptions::new()
                    .filename(path)
                    .create_if_missing(true)
            };
            let mut reader = SqliteConnection::connect_with(&connect(&live))
                .await
                .unwrap();
            let mut source = SqliteConnection::connect_with(&connect(&snapshot))
                .await
                .unwrap();
            sqlx::raw_sql(include_str!("../migrations/001_history_requests.sql"))
                .execute(&mut reader)
                .await
                .unwrap();
            sqlx::raw_sql("CREATE TABLE history(id INTEGER PRIMARY KEY, text, source, target, service, result, timestamp);
                INSERT INTO history VALUES(1,'a','en','zh','A','first',10),(2,'a','en','zh','A','second',11)")
                .execute(&mut source).await.unwrap();
            restore_history(&live, &snapshot).await.unwrap();
            let results =
                sqlx::query_scalar::<_, String>("SELECT results FROM history ORDER BY id")
                    .fetch_all(&mut reader)
                    .await
                    .unwrap();
            assert_eq!(results, [r#"{"A":"first"}"#, r#"{"A":"second"}"#]);

            sqlx::raw_sql(include_str!("../migrations/001_history_requests.sql"))
                .execute(&mut source)
                .await
                .unwrap();
            sqlx::query("UPDATE history SET request_id = 'same-request' WHERE id = 1")
                .execute(&mut source)
                .await
                .unwrap();
            restore_history(&live, &snapshot).await.unwrap();
            sqlx::query("UPDATE history SET results=json_patch(results,json_object('B','retry')) WHERE request_id='same-request'")
                .execute(&mut reader).await.unwrap();
            sqlx::query("ALTER TABLE history RENAME COLUMN results TO invalid_column")
                .execute(&mut source)
                .await
                .unwrap();
            assert!(restore_history(&live, &snapshot).await.is_err());
            let retry: String =
                sqlx::query_scalar("SELECT json_extract(results,'$.B') FROM history WHERE id=1")
                    .fetch_one(&mut reader)
                    .await
                    .unwrap();
            assert_eq!(retry, "retry");
        });
    }

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in files {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn reject_invalid_history_and_keep_live_data() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let live = dir.path().join("history.db");
            let snapshot = dir.path().join("backup.db");
            let mut reader = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&live)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(include_str!("../migrations/001_history_requests.sql"))
                .execute(&mut reader)
                .await
                .unwrap();
            sqlx::query(r#"INSERT INTO history VALUES(1,NULL,'local','en','zh','{"A":"keep"}',1)"#)
                .execute(&mut reader)
                .await
                .unwrap();
            fs::write(&snapshot, []).unwrap();
            assert!(restore_history(&live, &snapshot).await.is_err());

            let mut backup =
                SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&snapshot))
                    .await
                    .unwrap();
            sqlx::raw_sql(include_str!("../migrations/001_history_requests.sql"))
                .execute(&mut backup)
                .await
                .unwrap();
            for invalid in ["broken json", "[]", "{}", r#"{"A":null}"#, r#"{"A":{}}"#] {
                sqlx::query("INSERT OR REPLACE INTO history VALUES(1,NULL,'bad','en','zh',?,1)")
                    .bind(invalid)
                    .execute(&mut backup)
                    .await
                    .unwrap();
                assert!(restore_history(&live, &snapshot).await.is_err());
            }
            let text: String = sqlx::query_scalar("SELECT text FROM history")
                .fetch_one(&mut reader)
                .await
                .unwrap();
            assert_eq!(text, "local");

            // The older clear-history action dropped its AUTOINCREMENT table.
            sqlx::query("DROP TABLE history")
                .execute(&mut backup)
                .await
                .unwrap();
            restore_history(&live, &snapshot).await.unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM history")
                    .fetch_one(&mut reader)
                    .await
                    .unwrap(),
                0
            );
        });
    }

    #[test]
    fn file_failure_rolls_back_archive_restore() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let destination = dir.path();
            let options = SqliteConnectOptions::new().create_if_missing(true);
            let mut live = SqliteConnection::connect_with(
                &options.clone().filename(destination.join("history.db")),
            )
            .await
            .unwrap();
            sqlx::raw_sql(include_str!("../migrations/001_history_requests.sql"))
                .execute(&mut live)
                .await
                .unwrap();
            sqlx::query(r#"INSERT INTO history VALUES(1,NULL,'local','en','zh','{"A":"keep"}',1)"#)
                .execute(&mut live)
                .await
                .unwrap();
            let snapshot = destination.join("snapshot.db");
            let mut backup = SqliteConnection::connect_with(&options.filename(&snapshot))
                .await
                .unwrap();
            sqlx::raw_sql("CREATE TABLE history(id INTEGER PRIMARY KEY,text,source,target,service,result,timestamp);
                INSERT INTO history VALUES(2,'restored','en','zh','A','result',1)").execute(&mut backup).await.unwrap();
            backup.close().await.unwrap();
            let bytes = fs::read(snapshot).unwrap();
            let zip = archive(&[
                ("history.db", &bytes),
                ("config.json", b"new"),
                ("plugins/a/add.txt", b"created"),
                ("plugins/z", b"plugin"),
            ]);
            fs::write(destination.join("config.json"), b"original").unwrap();
            fs::create_dir_all(destination.join("plugins/z")).unwrap();

            assert!(restore_into(&zip, destination).await.is_err());
            assert_eq!(
                fs::read(destination.join("config.json")).unwrap(),
                b"original"
            );
            assert!(!destination.join("plugins/a").exists());
            assert!(destination.join("plugins/z").is_dir());
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT text FROM history")
                    .fetch_one(&mut live)
                    .await
                    .unwrap(),
                "local"
            );

            fs::remove_dir(destination.join("plugins/z")).unwrap();
            restore_into(&zip, destination).await.unwrap();
            assert_eq!(fs::read(destination.join("config.json")).unwrap(), b"new");
            assert_eq!(
                fs::read(destination.join("plugins/a/add.txt")).unwrap(),
                b"created"
            );
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT text FROM history")
                    .fetch_one(&mut live)
                    .await
                    .unwrap(),
                "restored"
            );
        });
    }
}
