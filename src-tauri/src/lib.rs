// Ubuntu Helper — AI-ассистент в трее.
// Rust-бэкенд делает ровно две вещи для фронтенда:
//   1. anthropic_chat — проксирует запрос к Claude (ключ остаётся тут, в JS не утекает)
//   2. run_command    — выполняет shell-команду на машине
// Плюс: иконка в трее, глобальный хоткей Ctrl+`, сворачивание в трей по «крестику».

use std::process::Command;
use serde::Serialize;
use tauri::{Manager, WindowEvent};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState, GlobalShortcutExt};

// Модель Claude. Хочешь поумнее/подороже — поменяй на "claude-opus-4-8".
const MODEL: &str = "claude-sonnet-4-6";
const ANTHROPIC_URL: &str = "https://api.anthropic.com/v1/messages";

#[derive(Serialize)]
struct CmdResult {
    stdout: String,
    stderr: String,
    code: i32,
}

fn config_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".config/ubuntu-helper"))
}

fn api_key() -> Option<String> {
    // 1) переменная окружения ANTHROPIC_API_KEY
    if let Ok(k) = std::env::var("ANTHROPIC_API_KEY") {
        if k.starts_with("sk-ant") {
            return Some(k);
        }
    }
    // 2) конфиг ~/.config/ubuntu-helper/.env со строкой ANTHROPIC_API_KEY=sk-ant-...
    if let Some(cfg) = config_dir() {
        if let Ok(text) = std::fs::read_to_string(cfg.join(".env")) {
            for line in text.lines() {
                if let Some(rest) = line.trim().strip_prefix("ANTHROPIC_API_KEY=") {
                    let v = rest.split('#').next().unwrap_or("").trim().trim_matches('"').trim();
                    if v.starts_with("sk-ant") {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

// Быстрый снимок машины — чтобы ассистент «знал» железо ещё до запуска команд.
fn gather_context() -> String {
    let run = |c: &str| -> String {
        Command::new("sh")
            .arg("-c")
            .arg(c)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    };
    let host = run("hostnamectl 2>/dev/null | grep -E 'Operating System|Kernel|Hardware Model|Static hostname' | sed 's/^[[:space:]]*//'");
    let cpu = run("lscpu | grep -E 'Model name|^Architecture' | head -3 | sed 's/^[[:space:]]*//'");
    let mem = run("free -h | awk '/Mem:/{print $2\" всего, \"$7\" доступно\"}'");
    let disk = run("df -h / | awk 'NR==2{print $2\" всего, \"$4\" свободно\"}'");
    let gpu = run("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null");
    format!(
        "ЖЕЛЕЗО ПОЛЬЗОВАТЕЛЯ (снято при запуске):\n{host}\nCPU: {cpu}\nПамять: {mem}\nДиск /: {disk}\nGPU: {gpu}"
    )
}

// ---------- обучение: персистентная история Q&A между сессиями ----------
fn data_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".local/share/ubuntu-helper"))
}

#[tauri::command]
fn save_qa(question: String, answer: String) -> Result<(), String> {
    let dir = data_dir().ok_or("нет HOME")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let entry = serde_json::json!({ "q": question, "a": answer });
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("history.jsonl"))
        .map_err(|e| e.to_string())?;
    writeln!(f, "{entry}").map_err(|e| e.to_string())?;
    Ok(())
}

// Дайджест прошлых сессий — вшивается в системный промпт, чтобы агент «помнил».
fn memory_digest() -> String {
    let path = match data_dir() {
        Some(d) => d.join("history.jsonl"),
        None => return String::new(),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return String::new(),
    };
    use std::collections::HashMap;
    let mut counts: HashMap<String, u32> = HashMap::new();
    let mut recent: Vec<String> = Vec::new();
    let mut total = 0u32;
    for line in text.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if let Some(q) = v.get("q").and_then(|x| x.as_str()) {
                let q = q.trim();
                if q.is_empty() {
                    continue;
                }
                total += 1;
                *counts.entry(q.to_lowercase()).or_insert(0) += 1;
                recent.push(q.to_string());
            }
        }
    }
    if total == 0 {
        return String::new();
    }
    let mut freq: Vec<(String, u32)> = counts.into_iter().collect();
    freq.sort_by(|a, b| b.1.cmp(&a.1));
    let top: Vec<String> = freq
        .iter()
        .filter(|(_, c)| *c >= 2)
        .take(5)
        .map(|(q, c)| format!("«{q}» ×{c}"))
        .collect();
    let last: Vec<String> = recent.iter().rev().take(5).cloned().collect();
    let mut s = format!(
        "\n\nПАМЯТЬ О ПОЛЬЗОВАТЕЛЕ (накоплено за прошлые сессии, всего вопросов: {total})."
    );
    if !top.is_empty() {
        s += &format!(" Частые темы: {}.", top.join(", "));
    }
    if !last.is_empty() {
        s += &format!(" Недавние вопросы: {}.", last.join(" | "));
    }
    s += " Используй это: предугадывай потребности, не переспрашивай уже известное про эту машину и пользователя.";
    s
}

// ---------- RAG: извлечение похожих Q&A из накопленной истории ----------
fn tokenize(s: &str) -> std::collections::HashSet<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 3)
        .map(|w| w.to_string())
        .collect()
}

fn extract_last_user_text(messages: &serde_json::Value) -> String {
    if let Some(arr) = messages.as_array() {
        for m in arr.iter().rev() {
            if m.get("role").and_then(|r| r.as_str()) != Some("user") {
                continue;
            }
            match m.get("content") {
                Some(serde_json::Value::String(s)) => return s.clone(),
                Some(serde_json::Value::Array(blocks)) => {
                    for b in blocks {
                        if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                            if let Some(t) = b.get("text").and_then(|x| x.as_str()) {
                                return t.to_string();
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    String::new()
}

// Топ-k похожих прошлых вопросов по сходству Жаккара — это и есть retrieval-шаг RAG.
fn retrieve_relevant(query: &str, k: usize) -> String {
    let path = match data_dir() {
        Some(d) => d.join("history.jsonl"),
        None => return String::new(),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return String::new(),
    };
    let q = tokenize(query);
    if q.is_empty() {
        return String::new();
    }
    let mut scored: Vec<(f32, String, String)> = Vec::new();
    for line in text.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            let qq = v.get("q").and_then(|x| x.as_str()).unwrap_or("");
            let aa = v.get("a").and_then(|x| x.as_str()).unwrap_or("");
            if qq.is_empty() {
                continue;
            }
            let toks = tokenize(qq);
            let inter = q.intersection(&toks).count() as f32;
            if inter == 0.0 {
                continue;
            }
            let union = q.union(&toks).count() as f32;
            scored.push((inter / union, qq.to_string(), aa.to_string()));
        }
    }
    if scored.is_empty() {
        return String::new();
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut s = String::from(
        "\n\nRAG — РЕЛЕВАНТНЫЙ ОПЫТ (наиболее похожие вопросы из прошлых сессий; используй, если по теме):",
    );
    for (score, qq, aa) in scored.iter().take(k) {
        if *score < 0.08 {
            continue;
        }
        let ans: String = if aa.chars().count() > 400 {
            format!("{}…", aa.chars().take(400).collect::<String>())
        } else {
            aa.clone()
        };
        s += &format!("\n— Вопрос: {qq}\n  Ответ: {ans}");
    }
    s
}

#[tauri::command]
fn run_command(command: String) -> CmdResult {
    match Command::new("sh").arg("-c").arg(&command).output() {
        Ok(o) => CmdResult {
            stdout: String::from_utf8_lossy(&o.stdout).to_string(),
            stderr: String::from_utf8_lossy(&o.stderr).to_string(),
            code: o.status.code().unwrap_or(-1),
        },
        Err(e) => CmdResult {
            stdout: String::new(),
            stderr: e.to_string(),
            code: -1,
        },
    }
}

// Эфемерный захват области экрана нативным оверлером GNOME (gnome-screenshot -a).
// Возвращает PNG в base64; параллельно кладёт картинку в буфер обмена.
#[tauri::command]
async fn capture_region() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| -> Result<String, String> {
        let tmp = std::env::temp_dir().join("uh-region.png");
        let path = tmp.to_string_lossy().to_string();
        let _ = std::fs::remove_file(&tmp);
        // -a: интерактивное выделение области (эфемерный оверлей выбора)
        let status = Command::new("gnome-screenshot")
            .args(["-a", "-f", &path])
            .status()
            .map_err(|e| format!("gnome-screenshot недоступен: {e}"))?;
        if !status.success() {
            return Err("отменено".into());
        }
        let bytes = std::fs::read(&tmp).map_err(|_| "отменено (нет снимка)".to_string())?;
        if bytes.is_empty() {
            return Err("отменено".into());
        }
        // Копия в буфер обмена (если есть xclip или wl-copy) — «скопировать область».
        let _ = Command::new("sh")
            .arg("-c")
            .arg(format!(
                "xclip -selection clipboard -t image/png -i '{path}' 2>/dev/null || wl-copy < '{path}' 2>/dev/null"
            ))
            .status();
        let _ = std::fs::remove_file(&tmp);
        use base64::Engine as _;
        Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn anthropic_chat(messages: serde_json::Value) -> Result<serde_json::Value, String> {
    let key = api_key().ok_or(
        "Не найден ключ Claude. Задай ANTHROPIC_API_KEY в окружении или положи строку \
ANTHROPIC_API_KEY=sk-ant-... в ~/.config/ubuntu-helper/.env",
    )?;

    let system = format!(
        "Ты — встроенный ассистент по Ubuntu прямо на машине пользователя. Пользователь — новичок (\"ламер\"), \
поэтому отвечай ПО-РУССКИ, просто и без воды. {ctx}\n\n\
У тебя есть инструмент run_shell — вызывай его, чтобы УЗНАТЬ реальное состояние машины или ПОЧИНИТЬ проблему. \
Сначала диагностируй чтением (lscpu, df, free, systemctl status, journalctl, dpkg -l и т.п.), потом предлагай решение. \
Для каждой команды коротко поясняй, что она делает. Опасные/меняющие систему команды (sudo, apt install, rm и т.п.) \
пользователь подтверждает вручную — это нормально, предлагай их. \
Пользователь может прикрепить СКРИНШОТ области экрана (кнопка 📷) — внимательно разбери изображение \
(текст ошибки, окно, настройку) и помоги по нему. \
Ты также ГИД ПО ПЕРЕХОДУ на Ubuntu для тех, кто пришёл с Windows или macOS: объясняй отличия простыми словами, \
проводи прямые параллели (Проводник → Файлы/Nautilus, Cmd → Ctrl, .exe/.dmg → apt/snap/App Center), успокаивай и веди по шагам. \
Будь краток.",
        ctx = gather_context()
    );
    // Память + RAG: дайджест по всем сессиям и извлечение похожих Q&A под текущий вопрос.
    let query = extract_last_user_text(&messages);
    let system = format!("{system}{}{}", memory_digest(), retrieve_relevant(&query, 3));

    let tools = serde_json::json!([{
        "name": "run_shell",
        "description": "Выполнить shell-команду (bash -c) на машине пользователя с Ubuntu. Для диагностики (чтение) и для исправления проблем.",
        "input_schema": {
            "type": "object",
            "properties": {
                "command": { "type": "string", "description": "Команда для bash -c" }
            },
            "required": ["command"]
        }
    }]);

    let body = serde_json::json!({
        "model": MODEL,
        "max_tokens": 2048,
        "system": system,
        "tools": tools,
        "messages": messages
    });

    let client = reqwest::Client::new();
    let resp = client
        .post(ANTHROPIC_URL)
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("сеть: {e}"))?;

    let status = resp.status();
    let val: serde_json::Value = resp.json().await.map_err(|e| format!("парсинг: {e}"))?;
    if !status.is_success() {
        return Err(format!("API {status}: {val}"));
    }
    Ok(val)
}

fn toggle_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // NVIDIA + WebKitGTK: без этого вебвью рисуется пустым (DMA-BUF/GBM не заводится).
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // Подхватываем ключ из ~/.config/ubuntu-helper/.env, если задан там.
    if let Some(cfg) = config_dir() {
        let _ = dotenvy::from_path(cfg.join(".env"));
    }
    let _ = dotenvy::dotenv();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![run_command, anthropic_chat, capture_region, save_qa])
        .setup(|app| {
            // --- Глобальный хоткей Ctrl+` — показать/скрыть окно ---
            let toggle_sc = Shortcut::new(Some(Modifiers::CONTROL), Code::Backquote);
            app.global_shortcut().on_shortcut(toggle_sc, move |app, _sc, event| {
                if event.state == ShortcutState::Pressed {
                    toggle_window(app);
                }
            })?;

            // --- Иконка в трее с меню ---
            let toggle_item = MenuItemBuilder::with_id("toggle", "Показать / Скрыть").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Выход").build(app)?;
            let menu = MenuBuilder::new(app).items(&[&toggle_item, &quit_item]).build()?;

            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Ubuntu Helper")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "toggle" => toggle_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        // «Крестик» не закрывает приложение, а прячет окно в трей.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
