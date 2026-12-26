//! «В проект…»: sends a screenshot, a text or a file link into a project
//! of Papka, the file manager.
//!
//! Papka lists its projects in `%LOCALAPPDATA%\Papka\projects.json`; each
//! has an inbox folder. An entry is a picture (if any) and a `.json` beside
//! it, written in that order, each through a temporary file and a rename,
//! so Papka never reads half an entry. Papka need not be running. The
//! format is described in Papka's `docs/INBOX.md`; the two programs share
//! nothing else.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const REGISTRY_FILE: &str = "projects.json";
pub const ACTIVE_FILE: &str = "active-project.json";
/// The project chosen last, beside Notch's other files.
pub const LAST_FILE: &str = "notch.papka.json";
const FORMAT: u32 = 1;
const MAX_CAPTION: usize = 500;
const MAX_TEXT: usize = 100_000;
/// A file name keeps this much of the caption.
const MAX_SLUG: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<PathBuf>,
    pub inbox: PathBuf,
}

#[derive(Deserialize)]
struct Registry {
    #[serde(default = "legacy_format")]
    format: u32,
    /// Read entry by entry: one odd entry (no inbox yet, an older format)
    /// must not hide the others.
    #[serde(default)]
    projects: Vec<serde_json::Value>,
}

// Older registries omitted the version.
fn legacy_format() -> u32 { 1 }

fn check_inbox(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) {
        return Err("Некорректный путь входящих. Проверьте папку проекта в Papka.".into());
    }
    Ok(())
}

/// Where Papka lists its projects, given `%LOCALAPPDATA%`.
pub fn registry_path(local_app_data: &Path) -> PathBuf {
    local_app_data.join("Papka").join(REGISTRY_FILE)
}

/// Papka's projects, in its order. A missing list means Papka has not
/// written one yet (it is not installed, or has no projects).
pub fn projects(registry: &Path) -> Result<Vec<Project>, String> {
    let raw = match fs::read_to_string(registry) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("Список проектов Papka не найден: запустите Papka и создайте проект".into())
        }
        Err(e) => return Err(format!("Список проектов Papka не читается: {e}")),
    };
    let registry: Registry = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("Список проектов Papka повреждён: {e}"))?;
    if registry.format != 1 {
        return Err(format!("Не поддерживается формат списка проектов Papka: {}", registry.format));
    }
    Ok(registry
        .projects
        .into_iter()
        .filter_map(|entry| serde_json::from_value::<Project>(entry).ok())
        .filter(|p| !p.id.is_empty() && !p.name.is_empty())
        .collect())
}

/// An ID alone is insufficient: Papka may have changed the destination
/// while the picker was open. Always write to the re-read registry entry,
/// never directly to a path supplied by the UI.
pub fn destination(registry: &Path, id: &str, shown_inbox: &str) -> Result<Project, String> {
    let mut matches = projects(registry)?.into_iter().filter(|p| p.id == id);
    let project = matches.next().ok_or("Проекта больше нет в списке Papka: выберите другой")?;
    if matches.next().is_some() || shown_inbox.is_empty() || project.inbox.to_str() != Some(shown_inbox) {
        return Err("Адрес проекта изменился или неоднозначен. Заново откройте список и проверьте папку входящих.".into());
    }
    check_inbox(&project.inbox)?;
    Ok(project)
}

/// Optional local hint from Papka; invalid or outdated hints never prevent sending.
pub fn active_project(registry: &Path, projects: &[Project]) -> Option<String> {
    #[derive(Deserialize)]
    struct Active { format: u32, project_id: Option<String> }
    let raw = fs::read_to_string(registry.parent()?.join(ACTIVE_FILE)).ok()?;
    let active: Active = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    if active.format != FORMAT { return None; }
    active.project_id.filter(|id| projects.iter().any(|p| &p.id == id))
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Source {
    /// Program file name, e.g. `acad.exe`.
    #[serde(default)]
    pub app: String,
    /// Title of its window, e.g. the drawing's name.
    #[serde(default)]
    pub window: String,
}

/// What is sent.
pub enum Payload<'a> {
    /// A PNG picture.
    Image(&'a [u8]),
    Text(&'a str),
    /// A link to a file or folder; the file itself stays where it is.
    File(&'a Path),
}

#[derive(Serialize)]
struct Sidecar<'a> {
    format: u32,
    kind: &'static str,
    created: String,
    caption: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<&'a Path>,
    source: &'a Source,
    project: &'a str,
}

/// A caption made safe for a file name: no `\ / : * ? " < > |`, no control
/// characters, no trailing dots or spaces (Windows drops them), short.
pub fn slug(caption: &str) -> String {
    let cleaned: String = caption
        .chars()
        .map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { ' ' } else { c })
        .collect();
    let words = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = words.chars().take(MAX_SLUG).collect();
    short.trim_end_matches(['.', ' ']).to_string()
}

fn write_picture(path: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("png.tmp");
    let mut file = fs::File::create_new(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    let written = file.write_all(data);
    drop(file);
    written.and_then(|_| fs::rename(&tmp, path)).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

/// Writes one entry into the project's inbox and returns its `.json`.
/// `now` is the local time with its offset.
pub fn send(
    project: &Project,
    payload: Payload<'_>,
    caption: &str,
    source: &Source,
    now: chrono::DateTime<chrono::FixedOffset>,
) -> Result<PathBuf, String> {
    check_inbox(&project.inbox)?;
    let caption: String = caption.trim().chars().take(MAX_CAPTION).collect();
    let (kind, fallback) = match &payload {
        Payload::Image(_) => ("image", "Снимок".to_string()),
        Payload::Text(text) => ("text", text.lines().find(|l| !l.trim().is_empty()).unwrap_or("Текст").to_string()),
        Payload::File(path) => ("file", path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Файл".into())),
    };
    let mut name = slug(if caption.is_empty() { &fallback } else { &caption });
    if name.is_empty() {
        name = "Запись".into();
    }
    fs::create_dir_all(&project.inbox)
        .map_err(|e| format!("Папка входящих проекта «{}» недоступна: {e}", project.name))?;
    // Names start with a sortable stamp; a second entry in the same second
    // gets " (2)".
    let base = format!("{} {name}", now.format("%Y%m%d-%H%M%S"));
    let text = match &payload {
        Payload::Text(text) => Some(if text.len() > MAX_TEXT { &text[..text.floor_char_boundary(MAX_TEXT)] } else { text }),
        _ => None,
    };
    let mut sidecar = Sidecar {
        format: FORMAT,
        kind,
        created: now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        caption: &caption,
        text,
        image: None,
        file: match &payload {
            Payload::File(path) => Some(path),
            _ => None,
        },
        source,
        project: &project.id,
    };
    // The staged sidecar is also our exclusive reservation for this name.
    // Write it before the PNG, publish it last: Papka only scans *.json.
    for n in 1..1000 {
        let stem = if n == 1 { base.clone() } else { format!("{base} ({n})") };
        let path = project.inbox.join(format!("{stem}.json"));
        let picture = path.with_extension("png");
        let tmp = path.with_extension("json.tmp");
        if path.exists() || picture.exists() {
            continue;
        }
        let mut staged = match fs::File::create_new(&tmp) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && !tmp.is_dir() => continue,
            Err(e) => return Err(format!("{}: {e}", tmp.display())),
        };
        // A concurrent sender may have finished between the lookup and
        // our reservation. Leave its entry (and any pending PNG) alone.
        if path.exists() || picture.exists() || picture.with_extension("png.tmp").exists() {
            drop(staged);
            let _ = fs::remove_file(&tmp);
            continue;
        }
        let result = (|| {
            if let Payload::Image(_) = &payload {
                sidecar.image = Some(format!("{stem}.png"));
            }
            let json = serde_json::to_vec_pretty(&sidecar).map_err(|e| e.to_string())?;
            staged.write_all(&json).map_err(|e| format!("{}: {e}", tmp.display()))?;
            drop(staged);
            if let Payload::Image(png) = &payload {
                write_picture(&picture, png)?;
            }
            fs::rename(&tmp, &path).map_err(|e| {
                if sidecar.image.is_some() {
                    let _ = fs::remove_file(&picture);
                }
                format!("{}: {e}", path.display())
            })
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        return result.map(|()| path);
    }
    Err("слишком много записей с одним именем".into())
}

/// The local time with its offset, as `send` wants it.
pub fn local_now() -> chrono::DateTime<chrono::FixedOffset> {
    chrono::Local::now().fixed_offset()
}

/// The project chosen last, to offer it first next time.
pub fn last_project(data_dir: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct Last {
        last: String,
    }
    let raw = fs::read_to_string(data_dir.join(LAST_FILE)).ok()?;
    serde_json::from_str::<Last>(&raw).ok().map(|l| l.last).filter(|id| !id.is_empty())
}

pub fn remember_project(data_dir: &Path, id: &str) {
    let json = serde_json::json!({ "last": id }).to_string();
    let _ = crate::settings::write_atomic(&data_dir.join(LAST_FILE), json.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("notch-papka-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn at(time: &str) -> chrono::DateTime<chrono::FixedOffset> {
        chrono::DateTime::parse_from_rfc3339(time).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn local_and_network_inboxes_are_supported() {
        for path in [r"C:\Проект\_Входящие", r"\\server\share\Проект\_Входящие"] {
            assert!(check_inbox(Path::new(path)).is_ok());
        }
        for path in [r"C:relative", r"\folder", r"C:\folder\..\other"] {
            assert!(check_inbox(Path::new(path)).is_err());
        }
    }

    #[test]
    fn rejects_invalid_destinations_and_unknown_registry_versions() {
        let base = dir("invalid-destination");
        let path = base.join(REGISTRY_FILE);
        for inbox in [PathBuf::from("relative"), base.join("..").join("other")] {
            let data = serde_json::json!({"format": 1, "projects": [
                {"id": "p", "name": "Проект", "inbox": inbox}
            ]});
            fs::write(&path, data.to_string()).unwrap();
            assert!(destination(&path, "p", inbox.to_str().unwrap()).is_err());
        }
        fs::write(&path, r#"{"format":2,"projects":[]}"#).unwrap();
        assert!(projects(&path).is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sending_requires_the_same_unique_inbox_that_was_shown() {
        let base = dir("destination");
        let path = base.join(REGISTRY_FILE);
        let a = Project { id: "p".into(), name: "Проект".into(), root: None, inbox: base.join("А") };
        let b = Project { inbox: base.join("Б"), ..a.clone() };
        let write = |list: &[&Project]| fs::write(&path, serde_json::json!({"projects": list}).to_string()).unwrap();
        let shown = a.inbox.to_str().unwrap();
        write(&[&a]);
        assert_eq!(destination(&path, "p", shown).unwrap(), a);
        assert!(destination(&path, "p", "").is_err());
        write(&[&b]);
        assert!(destination(&path, "p", shown).is_err());
        write(&[&a, &b]);
        assert!(destination(&path, "p", shown).is_err());
        write(&[]);
        assert!(destination(&path, "p", shown).is_err());
        assert!(!a.inbox.exists() && !b.inbox.exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn active_context_is_optional_and_validated_against_registry() {
        let base = dir("active-context");
        let registry = base.join(REGISTRY_FILE);
        let context = base.join(ACTIVE_FILE);
        let project = Project { id: "p-1".into(), name: "Project".into(), root: None, inbox: base.join("inbox") };
        let list = vec![project];
        assert_eq!(active_project(&registry, &list), None);
        for (raw, expected) in [
            (r#"{"format":1,"project_id":"p-1"}"#, Some("p-1".to_string())),
            (r#"{"format":1,"project_id":"deleted"}"#, None),
            (r#"{"format":1,"project_id":null}"#, None),
            (r#"{"format":2,"project_id":"p-1"}"#, None),
            ("{broken", None),
        ] {
            fs::write(&context, raw).unwrap();
            assert_eq!(active_project(&registry, &list), expected);
        }
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn projects_are_read_from_papkas_list() {
        let base = dir("registry");
        let path = registry_path(&base);
        assert!(projects(&path).unwrap_err().contains("запустите Papka"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "\u{feff}{\"format\":1,\"program\":\"Papka\",\"projects\":[{\"id\":\"p-1\",\"name\":\"Корпус 2\",\"root\":\"Z:/044\",\"inbox\":\"Z:/044/_Входящие\"},{\"id\":\"\",\"name\":\"x\",\"inbox\":\"y\"}]}").unwrap();
        let list = projects(&path).unwrap();
        assert_eq!(list.len(), 1, "an entry without a number is left out");
        // Entries without an inbox or with a null one are skipped; the rest stay.
        fs::write(&path, r#"{"projects":[{"id":"p-0","name":"Новый"},{"id":"p-9","name":"Старый","inbox":null},{"id":"p-1","name":"Корпус 2","inbox":"Z:/044/_Входящие"}]}"#).unwrap();
        assert_eq!(projects(&path).unwrap().iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["p-1"]);
        fs::write(&path, "\u{feff}{\"format\":1,\"program\":\"Papka\",\"projects\":[{\"id\":\"p-1\",\"name\":\"Корпус 2\",\"root\":\"Z:/044\",\"inbox\":\"Z:/044/_Входящие\"},{\"id\":\"\",\"name\":\"x\",\"inbox\":\"y\"}]}").unwrap();
        let list = projects(&path).unwrap();
        assert_eq!((list[0].name.as_str(), list[0].inbox.as_path()), ("Корпус 2", Path::new("Z:/044/_Входящие")));
        fs::write(&path, "{ broken").unwrap();
        assert!(projects(&path).unwrap_err().contains("повреждён"));
    }

    #[test]
    fn captions_become_safe_file_names() {
        assert_eq!(slug("Сверить привязку С-18: ось Б/4?"), "Сверить привязку С-18 ось Б 4");
        assert_eq!(slug("  конец с точкой... "), "конец с точкой");
        assert_eq!(slug("a\nb\tc"), "a b c");
        assert_eq!(slug(&"я".repeat(100)).chars().count(), MAX_SLUG);
        assert_eq!(slug("<>|"), "");
    }

    #[test]
    fn an_entry_is_a_picture_and_its_json() {
        let base = dir("send");
        let project = Project { id: "p-1".into(), name: "Корпус 2".into(), root: None, inbox: base.join("Корпус 2").join("_Входящие") };
        let source = Source { app: "acad.exe".into(), window: "Свайное поле.dwg".into() };
        let now = at("2026-11-17T14:32:05+03:00");
        let first = send(&project, Payload::Image(b"\x89PNG"), "Сверить привязку С-18", &source, now).unwrap();
        let second = send(&project, Payload::Image(b"\x89PNG"), "Сверить привязку С-18", &source, now).unwrap();
        assert!(first.ends_with("20261117-143205 Сверить привязку С-18.json"));
        assert!(second.ends_with("20261117-143205 Сверить привязку С-18 (2).json"), "same second, same caption");
        let json: serde_json::Value = serde_json::from_str(&fs::read_to_string(&first).unwrap()).unwrap();
        assert_eq!(json["kind"], "image");
        assert_eq!(json["image"], "20261117-143205 Сверить привязку С-18.png");
        assert_eq!(json["created"], "2026-11-17T14:32:05+03:00");
        assert_eq!((json["source"]["app"].as_str(), json["project"].as_str()), (Some("acad.exe"), Some("p-1")));
        assert_eq!(fs::read(project.inbox.join("20261117-143205 Сверить привязку С-18.png")).unwrap(), b"\x89PNG");
        let leftovers = fs::read_dir(&project.inbox).unwrap().filter(|e| e.as_ref().unwrap().path().to_string_lossy().ends_with(".tmp")).count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn failed_sidecar_does_not_leave_the_image_behind() {
        let base = dir("blocked-sidecar");
        let project = Project { id: "p".into(), name: "Тест".into(), root: None, inbox: base.clone() };
        let now = at("2026-11-17T14:32:05+03:00");
        let blocked = base.join("20261117-143205 Снимок.json.tmp");
        fs::create_dir(&blocked).unwrap();
        assert!(send(&project, Payload::Image(b"frame"), "", &Source::default(), now).is_err());
        assert!(blocked.is_dir());
        assert!(!base.join("20261117-143205 Снимок.png").exists());
        fs::remove_dir(&blocked).unwrap();
        let retry = send(&project, Payload::Image(b"frame"), "", &Source::default(), now).unwrap();
        assert_eq!(retry, base.join("20261117-143205 Снимок.json"));
        assert_eq!(fs::read_dir(&base).unwrap().count(), 2);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn simultaneous_senders_do_not_overwrite_a_reserved_name() {
        let base = dir("reserved");
        let project = Project { id: "p".into(), name: "Тест".into(), root: None, inbox: base.clone() };
        let now = at("2026-11-17T14:32:05+03:00");
        let reserved = base.join("20261117-143205 Снимок.json.tmp");
        fs::write(&reserved, b"other").unwrap();
        let sent = send(&project, Payload::Image(b"ours"), "", &Source::default(), now).unwrap();
        assert_eq!(sent, base.join("20261117-143205 Снимок (2).json"));
        assert_eq!(fs::read(reserved).unwrap(), b"other");
        assert_eq!(fs::read(sent.with_extension("png")).unwrap(), b"ours");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn simultaneous_entries_keep_matching_captions_and_pixels() {
        let base = dir("parallel-send");
        let project = Project { id: "p".into(), name: "Тест".into(), root: None, inbox: base.clone() };
        let now = at("2026-11-17T14:32:05+03:00");
        let ready = std::sync::Barrier::new(6);
        std::thread::scope(|scope| {
            for n in 0..6 {
                let (project, ready) = (&project, &ready);
                scope.spawn(move || {
                    let source = Source { app: n.to_string(), ..Default::default() };
                    ready.wait();
                    let path = send(project, Payload::Image(&[n]), "Кадр", &source, now).unwrap();
                    let entry: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
                    assert_eq!(entry["source"]["app"], source.app);
                    assert_eq!(fs::read(project.inbox.join(entry["image"].as_str().unwrap())).unwrap(), [n]);
                });
            }
        });
        assert_eq!(fs::read_dir(&base).unwrap().count(), 12);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn texts_and_file_links_need_no_picture() {
        let base = dir("kinds");
        let project = Project { id: "p-2".into(), name: "Остров".into(), root: None, inbox: base.join("in") };
        let none = Source::default();
        let now = at("2026-11-17T15:00:00+03:00");
        let text = send(&project, Payload::Text("\n Позвонить ГИПу\nпо узлу Б/4"), "", &none, now).unwrap();
        assert!(text.ends_with("20261117-150000 Позвонить ГИПу.json"), "no caption: the first line names it");
        let json: serde_json::Value = serde_json::from_str(&fs::read_to_string(&text).unwrap()).unwrap();
        assert_eq!((json["kind"].as_str(), json["text"].as_str(), json.get("image")), (Some("text"), Some("\n Позвонить ГИПу\nпо узлу Б/4"), None));
        let file = send(&project, Payload::File(Path::new("Z:/044/Сваи.dwg")), "", &none, now).unwrap();
        let json: serde_json::Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!((json["kind"].as_str(), json["file"].as_str()), (Some("file"), Some("Z:/044/Сваи.dwg")));
        assert!(file.ends_with("20261117-150000 Сваи.dwg.json"));
    }

    #[test]
    fn an_unreachable_inbox_is_reported_by_name() {
        let base = dir("blocked");
        fs::write(base.join("file"), b"x").unwrap();
        let project = Project { id: "p-3".into(), name: "Сеть".into(), root: None, inbox: base.join("file").join("in") };
        let error = send(&project, Payload::Text("x"), "", &Source::default(), at("2026-11-17T15:00:00+03:00")).unwrap_err();
        assert!(error.contains("«Сеть»"), "{error}");
    }

    #[test]
    fn the_last_project_is_remembered() {
        let base = dir("last");
        assert_eq!(last_project(&base), None);
        remember_project(&base, "p-7");
        assert_eq!(last_project(&base).as_deref(), Some("p-7"));
    }
}
