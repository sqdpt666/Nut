//! Tasks, notes and local material references for 牢坚果 (Keynest).
//!
//! Task and note content is versioned and synchronized like password entries.
//! Material references intentionally carry only an opaque id and a display
//! name on the wire. Absolute local paths, mount modes and file bytes live in
//! `MaterialLocation` entries that never enter a sync snapshot.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

pub const MAX_TASKS: usize = 20_000;
pub const MAX_NOTES: usize = 20_000;
pub const MAX_COMBINED_RECORDS: usize = 30_000;
pub const MAX_MATERIALS_PER_RECORD: usize = 128;
pub const MAX_MATERIALS: usize = 40_000;
pub const TASK_TITLE_MAX: usize = 160;
pub const NOTE_TITLE_MAX: usize = 200;
/// Task details and note bodies can embed compressed pasted images as data
/// URLs, so their encrypted text budget is larger than plain metadata.
pub const MAX_BODY_CHARS: usize = 2_000_000;

pub const CATEGORIES: [&str; 6] = ["资料", "网址", "数据", "素材", "笔记", "其他"];
pub const QUADRANT_LABELS: [&str; 4] = [
    "重要且紧急 · 马上做",
    "重要不紧急 · 计划做",
    "紧急不重要 · 委托处理",
    "不重要不紧急 · 稍后做",
];

fn default_quadrant() -> u8 {
    2
}
fn default_category() -> String {
    "资料".into()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialRef {
    pub id: String,
    pub name: String,
}

/// Synced note. The optional URL is text, not a fetched attachment.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub source_url: String,
    #[serde(default = "default_category")]
    pub category: String,
    #[serde(default)]
    pub materials: Vec<MaterialRef>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Synced task. `quadrant` is 1..=4 in Eisenhower order (urgent-important first).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub details: String,
    #[serde(default = "default_quadrant")]
    pub quadrant: u8,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub due_date: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub note_ids: Vec<String>,
    #[serde(default)]
    pub materials: Vec<MaterialRef>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MaterialMode {
    /// Reference the original system file in place; never copies or deletes it.
    Link,
    /// Copy the file into the vault-adjacent managed material directory.
    Copy,
    /// Move the original into the managed material directory.
    Move,
}
impl MaterialMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "link" => Ok(Self::Link),
            "copy" => Ok(Self::Copy),
            "move" => Ok(Self::Move),
            _ => Err("资料挂载方式无效，只支持 link、copy 或 move".into()),
        }
    }
    pub fn managed(self) -> bool {
        matches!(self, Self::Copy | Self::Move)
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Link => "映射原文件",
            Self::Copy => "复制到牢坚果资料目录",
            Self::Move => "移动到牢坚果资料目录",
        }
    }
}

/// Device-local only. Never included in a SyncRecord.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialLocation {
    pub mode: MaterialMode,
    pub path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMaterialView {
    pub mode: MaterialMode,
    pub mode_label: String,
    pub path: String,
    pub available: bool,
    pub managed: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialView {
    pub id: String,
    pub name: String,
    /// None means only the name was synchronized to this device.
    pub local: Option<LocalMaterialView>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub id: String,
    pub title: String,
    pub details: String,
    pub quadrant: u8,
    pub source: String,
    pub due_date: String,
    pub completed: bool,
    pub note_ids: Vec<String>,
    pub materials: Vec<MaterialView>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteView {
    pub id: String,
    pub title: String,
    pub body: String,
    pub source_url: String,
    pub category: String,
    pub materials: Vec<MaterialView>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceView {
    pub tasks: Vec<TaskView>,
    pub notes: Vec<NoteView>,
    /// Desktop builds can mount local system files; phones only show names.
    pub local_files: bool,
    pub managed_hint: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInput {
    pub title: String,
    #[serde(default)]
    pub details: String,
    #[serde(default = "default_quadrant")]
    pub quadrant: u8,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub due_date: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub note_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInput {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub source_url: String,
    #[serde(default = "default_category")]
    pub category: String,
}

pub(crate) fn normalize_multiline(value: &str) -> String {
    value.replace("\r\n", "\n").replace('\r', "\n")
}

pub(crate) fn clean_title(value: &str, max: usize, kind: &str) -> Result<String, String> {
    let title = value.trim();
    if title.is_empty() {
        return Err(format!("请填写{kind}标题"));
    }
    if title.chars().count() > max {
        return Err(format!("{kind}标题不能超过 {max} 个字符"));
    }
    if title.chars().any(char::is_control) {
        return Err(format!("{kind}标题不能包含换行或控制字符"));
    }
    Ok(title.to_owned())
}

pub(crate) fn validate_text(value: &str, max: usize, label: &str) -> Result<(), String> {
    if value.chars().count() > max {
        return Err(format!("{label}不能超过 {max} 个字符"));
    }
    if value
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(format!("{label}包含不支持的控制字符"));
    }
    Ok(())
}

pub(crate) fn clean_source(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.chars().count() > 40 {
        return Err("来源说明不能超过 40 个字符".into());
    }
    if value.chars().any(|c| c.is_control() && c != '\t') {
        return Err("来源说明不能包含换行或控制字符".into());
    }
    Ok(value.to_owned())
}

fn valid_date(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return false;
    }
    let year: u32 = value[0..4].parse().unwrap_or(0);
    let month: u32 = value[5..7].parse().unwrap_or(0);
    let day: u32 = value[8..10].parse().unwrap_or(0);
    if !(1900..=9999).contains(&year) || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    day <= max_day
}

pub(crate) fn clean_due_date(value: &str) -> Result<String, String> {
    let value = value.trim();
    if !valid_date(value) {
        return Err("日期格式应为有效的 YYYY-MM-DD，或留空".into());
    }
    Ok(value.to_owned())
}

pub(crate) fn clean_category(value: &str) -> Result<String, String> {
    let value = value.trim();
    if CATEGORIES.contains(&value) {
        return Ok(value.to_owned());
    }
    Err("笔记分类无效".into())
}

pub(crate) fn clean_url(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.chars().count() > 2048 {
        return Err("来源网址不能超过 2048 个字符".into());
    }
    if value.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("来源网址不能包含空白或控制字符".into());
    }
    if !value.is_empty() && !(value.starts_with("https://") || value.starts_with("http://")) {
        return Err("来源网址需以 http:// 或 https:// 开头，或留空".into());
    }
    Ok(value.to_owned())
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn clean_note_ids(
    values: &[String],
    existing: &HashSet<String>,
) -> Result<Vec<String>, String> {
    if values.len() > 128 {
        return Err("任务关联的笔记数量不能超过 128 条".into());
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in values {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if !valid_id(value) {
            return Err("关联的笔记标识无效".into());
        }
        // Dangling references are dropped locally (for example after a peer
        // deleted a note). References to real notes keep their input order.
        if existing.contains(value) && seen.insert(value.to_owned()) {
            out.push(value.to_owned());
        }
    }
    Ok(out)
}

pub(crate) fn validate_material_ref(material: &MaterialRef) -> Result<(), String> {
    if !valid_id(&material.id) {
        return Err("资料引用标识无效".into());
    }
    let name = material.name.as_str();
    if name.is_empty()
        || name.trim() != name
        || name.chars().count() > 200
        || name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
    {
        return Err("资料名称无效（只同步名称，不允许路径分隔符）".into());
    }
    Ok(())
}

pub(crate) fn validate_materials(materials: &[MaterialRef]) -> Result<HashSet<String>, String> {
    if materials.len() > MAX_MATERIALS_PER_RECORD {
        return Err("单条记录挂载的资料不能超过 128 个".into());
    }
    let mut ids = HashSet::new();
    for material in materials {
        validate_material_ref(material)?;
        if !ids.insert(material.id.clone()) {
            return Err("同一条记录包含重复的资料引用".into());
        }
    }
    Ok(ids)
}

pub(crate) fn validate_task(task: &Task) -> Result<(), String> {
    if !valid_id(&task.id)
        || task.created_at == 0
        || task.updated_at == 0
        || task.updated_at < task.created_at
    {
        return Err("任务记录的标识或时间无效".into());
    }
    if clean_title(&task.title, TASK_TITLE_MAX, "任务")? != task.title {
        return Err("任务标题不是规范化格式".into());
    }
    if !(1..=4).contains(&task.quadrant) {
        return Err("任务象限必须为 1–4".into());
    }
    validate_text(&task.details, MAX_BODY_CHARS, "任务详情")?;
    if normalize_multiline(&task.details) != task.details {
        return Err("任务详情换行格式不规范".into());
    }
    if clean_source(&task.source)? != task.source {
        return Err("任务来源不是规范化格式".into());
    }
    if clean_due_date(&task.due_date)? != task.due_date {
        return Err("任务截止日期格式无效".into());
    }
    if task.due_date.chars().any(|c| c.is_control()) {
        return Err("任务截止日期格式无效".into());
    }
    let mut notes = HashSet::new();
    if task.note_ids.len() > 128
        || task
            .note_ids
            .iter()
            .any(|id| !valid_id(id) || !notes.insert(id.clone()))
    {
        return Err("任务关联的笔记列表无效".into());
    }
    validate_materials(&task.materials)?;
    Ok(())
}

pub(crate) fn validate_note(note: &Note) -> Result<(), String> {
    if !valid_id(&note.id)
        || note.created_at == 0
        || note.updated_at == 0
        || note.updated_at < note.created_at
    {
        return Err("笔记记录的标识或时间无效".into());
    }
    if clean_title(&note.title, NOTE_TITLE_MAX, "笔记")? != note.title {
        return Err("笔记标题不是规范化格式".into());
    }
    validate_text(&note.body, MAX_BODY_CHARS, "笔记正文")?;
    if normalize_multiline(&note.body) != note.body {
        return Err("笔记正文换行格式不规范".into());
    }
    if clean_url(&note.source_url)? != note.source_url {
        return Err("笔记来源网址不是规范化格式".into());
    }
    if clean_category(&note.category)? != note.category {
        return Err("笔记分类无效".into());
    }
    validate_materials(&note.materials)?;
    Ok(())
}

pub(crate) fn validate_location(location: &MaterialLocation) -> Result<(), String> {
    if location.path.is_empty()
        || location.path.len() > 4096
        || location.path.trim() != location.path
        || location.path.chars().any(char::is_control)
    {
        return Err("本机资料路径无效".into());
    }
    Ok(())
}

pub(crate) fn material_views(
    materials: &[MaterialRef],
    locations: &BTreeMap<String, MaterialLocation>,
) -> Vec<MaterialView> {
    materials
        .iter()
        .map(|material| {
            let local = locations
                .get(&material.id)
                .map(|location| LocalMaterialView {
                    mode: location.mode,
                    mode_label: location.mode.label().into(),
                    path: location.path.clone(),
                    available: std::fs::metadata(&location.path).is_ok_and(|m| m.is_file()),
                    managed: location.mode.managed(),
                });
            MaterialView {
                id: material.id.clone(),
                name: material.name.clone(),
                local,
            }
        })
        .collect()
}

pub(crate) fn task_view(task: &Task, locations: &BTreeMap<String, MaterialLocation>) -> TaskView {
    TaskView {
        id: task.id.clone(),
        title: task.title.clone(),
        details: task.details.clone(),
        quadrant: task.quadrant,
        source: task.source.clone(),
        due_date: task.due_date.clone(),
        completed: task.completed,
        note_ids: task.note_ids.clone(),
        materials: material_views(&task.materials, locations),
        created_at: task.created_at,
        updated_at: task.updated_at,
    }
}

pub(crate) fn note_view(note: &Note, locations: &BTreeMap<String, MaterialLocation>) -> NoteView {
    NoteView {
        id: note.id.clone(),
        title: note.title.clone(),
        body: note.body.clone(),
        source_url: note.source_url.clone(),
        category: note.category.clone(),
        materials: material_views(&note.materials, locations),
        created_at: note.created_at,
        updated_at: note.updated_at,
    }
}

pub(crate) fn workspace_view(
    tasks: &[Task],
    notes: &[Note],
    locations: &BTreeMap<String, MaterialLocation>,
    managed_hint: String,
) -> WorkspaceView {
    WorkspaceView {
        local_files: cfg!(windows),
        managed_hint,
        tasks: tasks.iter().map(|t| task_view(t, locations)).collect(),
        notes: notes.iter().map(|n| note_view(n, locations)).collect(),
    }
}
