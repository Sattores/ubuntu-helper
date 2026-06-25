// Ubuntu Helper — фронтенд. Ведёт цикл агента: спрашивает Claude, выполняет
// команды (read-only авто, опасные — с подтверждением), показывает чат.
const { invoke } = window.__TAURI__.core;

const chat = () => document.getElementById("chat");
const inputEl = () => document.getElementById("input");

// История диалога в формате Anthropic Messages API.
let messages = [];
let busy = false;
let pendingImage = null; // base64 PNG прикреплённого скриншота

// ---------- UI helpers ----------
function addMsg(text, cls) {
  const el = document.createElement("div");
  el.className = "msg " + cls;
  el.textContent = text;
  chat().appendChild(el);
  chat().scrollTop = chat().scrollHeight;
  return el;
}

// Сообщение пользователя со скриншотом (+ опц. текст).
function addImgMsg(b64, text) {
  const el = document.createElement("div");
  el.className = "msg user";
  const img = document.createElement("img");
  img.className = "shot";
  img.src = "data:image/png;base64," + b64;
  el.appendChild(img);
  if (text) {
    const t = document.createElement("div");
    t.textContent = text;
    el.appendChild(t);
  }
  chat().appendChild(el);
  chat().scrollTop = chat().scrollHeight;
}

// ---------- ответы агента как виджеты (markdown → карточки) ----------
function escapeHtml(s) {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}
function inlineMd(t) {
  return escapeHtml(t)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*(?!\*)/g, "$1<em>$2</em>");
}
function mdToHtml(md) {
  const lines = md.split("\n");
  let html = "", i = 0;
  const isUL = (l) => /^\s*[-*]\s+/.test(l);
  const isOL = (l) => /^\s*\d+\.\s+/.test(l);
  const isTbl = (l) => /^\s*\|.*\|\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {                       // блок кода
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      html += `<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`;
      continue;
    }
    if (isTbl(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) { // таблица
      const row = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = row(line); i += 2; const rows = [];
      while (i < lines.length && isTbl(lines[i])) { rows.push(row(lines[i])); i++; }
      html += "<table><thead><tr>" + head.map((h) => `<th>${inlineMd(h)}</th>`).join("") +
        "</tr></thead><tbody>" + rows.map((r) => "<tr>" + r.map((c) => `<td>${inlineMd(c)}</td>`).join("") + "</tr>").join("") +
        "</tbody></table>";
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const lvl = Math.min(h[1].length + 2, 6); html += `<h${lvl}>${inlineMd(h[2])}</h${lvl}>`; i++; continue; }
    if (isUL(line)) {
      const it = [];
      while (i < lines.length && isUL(lines[i])) { it.push(lines[i].replace(/^\s*[-*]\s+/, "")); i++; }
      html += "<ul>" + it.map((x) => `<li>${inlineMd(x)}</li>`).join("") + "</ul>";
      continue;
    }
    if (isOL(line)) {
      const it = [];
      while (i < lines.length && isOL(lines[i])) { it.push(lines[i].replace(/^\s*\d+\.\s+/, "")); i++; }
      html += "<ol>" + it.map((x) => `<li>${inlineMd(x)}</li>`).join("") + "</ol>";
      continue;
    }
    if (/^\s*$/.test(line)) { i++; continue; }
    const para = [line]; i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^```/.test(lines[i]) &&
      !isUL(lines[i]) && !isOL(lines[i]) && !/^#{1,6}\s+/.test(lines[i]) && !isTbl(lines[i])) {
      para.push(lines[i]); i++;
    }
    html += "<p>" + para.map(inlineMd).join("<br>") + "</p>";
  }
  return html;
}
function addBotMsg(md) {
  const el = document.createElement("div");
  el.className = "msg bot widget";
  el.innerHTML = mdToHtml(md);
  chat().appendChild(el);
  chat().scrollTop = chat().scrollHeight;
  return el;
}

function showAttach(b64) {
  document.getElementById("attach-img").src = "data:image/png;base64," + b64;
  document.getElementById("attach").hidden = false;
}
function clearAttach() {
  pendingImage = null;
  document.getElementById("attach").hidden = true;
}

function addCmd(command, status) {
  const el = document.createElement("div");
  el.className = "cmd " + (status || "");
  el.innerHTML = `<code></code><span class="tag"></span>`;
  el.querySelector("code").textContent = "$ " + command;
  el.querySelector(".tag").textContent = status === "run" ? "выполнено" : status === "skip" ? "пропущено" : "";
  chat().appendChild(el);
  chat().scrollTop = chat().scrollHeight;
  return el;
}

// ---------- пользовательские правила подтверждений ----------
// Список префиксов команд, которые выполняются БЕЗ подтверждения.
function loadRules() {
  try { return JSON.parse(localStorage.getItem("uh_rules") || "[]"); } catch { return []; }
}
function saveRules(r) { localStorage.setItem("uh_rules", JSON.stringify(r)); }
function addRule(p) { const r = loadRules(); if (p && !r.includes(p)) { r.push(p); saveRules(r); } }
function removeRule(p) { saveRules(loadRules().filter((x) => x !== p)); }
// Префикс-предложение для команды: без sudo, первые 1–2 значимых токена.
function rulePrefix(cmd) {
  const s = cmd.trim().replace(/^sudo\s+/, "");
  const toks = s.split(/\s+/);
  if (toks.length >= 2 && !toks[1].startsWith("-")) return toks.slice(0, 2).join(" ");
  return toks[0] || s;
}
function isAllowedByRule(cmd) {
  const s = cmd.trim().replace(/^sudo\s+/, "");
  return loadRules().some((p) => s.startsWith(p));
}

// Модальное подтверждение опасной команды. Возвращает Promise<boolean>.
function confirmCmd(command) {
  const prefix = rulePrefix(command);
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "confirm";
    box.innerHTML = `
      <div class="confirm-title">Выполнить команду?</div>
      <code></code>
      <div class="confirm-btns">
        <button class="yes">Выполнить</button>
        <button class="always"></button>
        <button class="no">Отмена</button>
      </div>`;
    box.querySelector("code").textContent = command;
    box.querySelector(".always").textContent = `✓ Не спрашивать про «${prefix}»`;
    box.querySelector(".yes").onclick = () => { box.remove(); resolve(true); };
    box.querySelector(".always").onclick = () => { addRule(prefix); box.remove(); resolve(true); };
    box.querySelector(".no").onclick = () => { box.remove(); resolve(false); };
    chat().appendChild(box);
    chat().scrollTop = chat().scrollHeight;
  });
}

// ---------- классификация команд ----------
// Read-only команды выполняем сразу. Всё, что меняет систему — с подтверждением.
const SAFE = /^\s*(sudo\s+)?(lscpu|lsblk|free|df|du|cat|ls|pwd|whoami|id|uname|hostnamectl|date|uptime|ps|systemctl\s+status|systemctl\s+--type|journalctl|dpkg\s+-[ls]|dpkg-query|apt\s+list|apt-cache|apt-mark\s+showmanual|ip\b|ss\b|nvidia-smi|echo|grep|find|which|type|env|printenv|wc|head|tail|stat|file|lsusb|lspci|sensors|nproc|getconf|systemd-analyze)\b/;
const DANGER = /\b(rm|dd|mkfs|chmod|chown|chgrp|mv|kill|pkill|reboot|shutdown|tee|truncate|ufw|usermod|userdel|passwd|fdisk|parted|wipefs)\b|\bapt(-get)?\s+(install|remove|purge|autoremove|upgrade|full-upgrade|dist-upgrade)\b|\bsystemctl\s+(start|stop|restart|reload|enable|disable|mask)\b|\bsnap\s+(install|remove)\b|\bpip3?\s+install\b|\bnpm\s+(install|i|uninstall)\b|>|>>/;

function needsConfirm(cmd) {
  if (isAllowedByRule(cmd)) return false; // пользователь сам разрешил такие
  if (DANGER.test(cmd)) return true;     // явно меняет систему → спрашиваем
  if (SAFE.test(cmd)) return false;      // явно read-only → можно сразу
  return true;                            // неизвестное → на всякий случай спрашиваем
}

// ---------- панель управления правилами (⚙) ----------
function renderRules() {
  const list = document.getElementById("rules-list");
  if (!list) return;
  const r = loadRules();
  list.innerHTML = "";
  if (!r.length) {
    list.innerHTML = '<div class="rules-empty">Пока нет своих правил. Они появятся, когда нажмёшь «Не спрашивать про…» в подтверждении.</div>';
    return;
  }
  for (const p of r) {
    const row = document.createElement("div");
    row.className = "rule-row";
    const code = document.createElement("code");
    code.textContent = p;
    const del = document.createElement("button");
    del.className = "rule-del";
    del.textContent = "✕";
    del.title = "Удалить правило";
    del.onclick = () => { removeRule(p); renderRules(); };
    row.append(code, del);
    list.appendChild(row);
  }
}

// ---------- выполнение одного tool_use ----------
async function execTool(command) {
  let result;
  if (needsConfirm(command)) {
    const ok = await confirmCmd(command);
    if (!ok) {
      addCmd(command, "skip");
      return "Пользователь отклонил выполнение этой команды.";
    }
  }
  addCmd(command, "run");
  const r = await invoke("run_command", { command });
  result =
    (r.stdout ? r.stdout : "") +
    (r.stderr ? "\n[stderr]\n" + r.stderr : "") +
    `\n[код выхода: ${r.code}]`;
  // Ограничим объём, чтобы не раздувать контекст.
  if (result.length > 6000) result = result.slice(0, 6000) + "\n…(обрезано)";
  return result.trim();
}

// ---------- главный цикл агента ----------
async function send(text) {
  if (busy) return;
  if (!text && !pendingImage) return;
  busy = true;

  if (text) remember(text); // копим статистику частых запросов

  // показать сообщение пользователя (со скрином, если прикреплён)
  if (pendingImage) addImgMsg(pendingImage, text);
  else addMsg(text, "user");

  // собрать content для Anthropic API
  let content;
  if (pendingImage) {
    content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: pendingImage } }];
    if (text) content.push({ type: "text", text });
  } else {
    content = text;
  }
  messages.push({ role: "user", content });
  clearAttach();
  renderChips(); // обновить эфемерные кнопки

  const thinking = addMsg("…думаю", "bot pending");
  let answerAcc = ""; // копим финальный ответ для сохранения в историю

  try {
    // Цикл: модель может несколько раз сходить в инструменты, прежде чем ответить.
    for (let step = 0; step < 12; step++) {
      const resp = await invoke("anthropic_chat", { messages });
      const blocks = resp.content || [];
      messages.push({ role: "assistant", content: blocks });

      // Текстовые блоки — показать как виджет (markdown → карточка).
      const texts = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (texts) {
        answerAcc += (answerAcc ? "\n\n" : "") + texts;
        if (thinking.parentNode && thinking.classList.contains("pending")) {
          thinking.innerHTML = mdToHtml(texts);
          thinking.classList.remove("pending");
          thinking.classList.add("widget");
        } else {
          addBotMsg(texts);
        }
      }

      const toolUses = blocks.filter((b) => b.type === "tool_use");
      if (toolUses.length === 0) {
        if (thinking.parentNode && thinking.classList.contains("pending")) thinking.remove();
        break; // финальный ответ получен
      }

      // Выполняем каждый инструмент, собираем tool_result.
      const toolResults = [];
      for (const tu of toolUses) {
        const cmd = (tu.input && tu.input.command) || "";
        const out = await execTool(cmd);
        toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: out });
      }
      messages.push({ role: "user", content: toolResults });
      // петля продолжается — модель увидит вывод команд
    }
    // ГЛОБАЛЬНАЯ память: сохранить Q&A на диск (учится по всем сессиям)
    if (text && answerAcc.trim()) {
      invoke("save_qa", { question: text, answer: answerAcc.trim() }).catch(() => {});
    }
  } catch (e) {
    if (thinking.parentNode) thinking.remove();
    addMsg("Ошибка: " + e, "bot error");
  } finally {
    busy = false;
    saveSession(); // ЛОКАЛЬНАЯ память: текущий диалог переживёт перезапуск
  }
}

// ---------- память частых запросов («эфемеры») ----------
const DEFAULT_CHIPS = [
  "Почему мало места на диске?",
  "Что грузит память?",
  "Какие обновления доступны?",
  "Покажи нагрузку и температуру",
];

function loadFreq() {
  try { return JSON.parse(localStorage.getItem("uh_freq") || "{}"); } catch { return {}; }
}
function remember(text) {
  const key = text.trim();
  if (key.length < 3 || key.length > 80) return; // только короткие осмысленные запросы
  const f = loadFreq();
  f[key] = (f[key] || 0) + 1;
  localStorage.setItem("uh_freq", JSON.stringify(f));
}
// Топ запросов, что встречались ≥2 раз; если истории нет — дефолтные подсказки.
function topQueries(n) {
  const f = loadFreq();
  const top = Object.entries(f).sort((a, b) => b[1] - a[1]).filter(([, c]) => c >= 2).slice(0, n).map(([k]) => k);
  return top.length ? top : DEFAULT_CHIPS;
}
// Эфемер «переход на Ubuntu» — пиновые кнопки для тех, кто с Windows/macOS.
const ONBOARD = [
  {
    label: "🪟 Перехожу с Windows",
    prompt:
      "Я новичок и перехожу на Ubuntu с Windows. Объясни простыми словами главные отличия и что делать иначе: " +
      "где «Пуск» и панель задач, как устанавливать программы (вместо .exe — App Center / apt / snap), " +
      "аналог Проводника, антивирус (нужен ли), Диск C:/D: и файловая система, горячие клавиши, обновления. " +
      "Кратко, по пунктам, с прямыми параллелями Windows → Ubuntu.",
  },
  {
    label: "🍎 Перехожу с macOS",
    prompt:
      "Я новичок и перехожу на Ubuntu с macOS. Объясни простыми словами главные отличия и что делать иначе: " +
      "клавиша Cmd → Ctrl, аналог Finder и Spotlight, установка приложений (вместо .dmg / App Store), " +
      "жесты тачпада, Dock и верхнее меню, Time Machine аналог, горячие клавиши. " +
      "Кратко, по пунктам, с прямыми параллелями macOS → Ubuntu.",
  },
];

function renderChips() {
  const bar = document.getElementById("chips");
  if (!bar) return;
  bar.innerHTML = "";
  // пиновые эфемеры перехода
  for (const o of ONBOARD) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip onboard";
    b.textContent = o.label;
    b.title = "Гид по бесшовному переходу на Ubuntu";
    b.onclick = () => { if (!busy) send(o.prompt); };
    bar.appendChild(b);
  }
  // частые запросы пользователя
  for (const q of topQueries(5)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = q;
    b.title = "Частый запрос — нажми, чтобы повторить";
    b.onclick = () => { if (!busy) send(q); };
    bar.appendChild(b);
  }
}

// ---------- ЛОКАЛЬНАЯ память: текущая сессия переживает перезапуск ----------
function saveSession() {
  try { localStorage.setItem("uh_session", JSON.stringify(messages)); } catch {}
}
function loadSession() {
  try {
    const m = JSON.parse(localStorage.getItem("uh_session") || "[]");
    if (Array.isArray(m)) messages = m;
  } catch {}
}
function restoreSessionUI() {
  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") { addMsg(msg.content, "user"); continue; }
      if (Array.isArray(msg.content)) {
        const img = msg.content.find((b) => b.type === "image");
        const txt = msg.content.find((b) => b.type === "text");
        if (img) addImgMsg(img.source.data, txt ? txt.text : "");
        else if (txt) addMsg(txt.text, "user"); // tool_result блоки не показываем
      }
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const t = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (t) addBotMsg(t);
    }
  }
}
function newSession() {
  messages = [];
  localStorage.removeItem("uh_session");
  chat().innerHTML =
    '<div class="msg bot">Новая сессия. Прошлый диалог сохранён в глобальную память — я продолжаю учиться. Спрашивай! 🐧</div>';
}

// ---------- ввод ----------
window.addEventListener("DOMContentLoaded", () => {
  const ta = inputEl();
  loadSession();        // ← восстановить прошлый локальный диалог
  restoreSessionUI();
  renderChips();

  // авто-высота textarea
  ta.addEventListener("input", () => {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 140) + "px";
  });
  // Enter — отправить, Shift+Enter — перенос строки
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const t = ta.value.trim();
      ta.value = ""; ta.style.height = "auto";
      send(t);
    }
  });
  document.getElementById("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const t = ta.value.trim();
    ta.value = ""; ta.style.height = "auto";
    send(t);
  });

  // 📷 — захват области экрана
  document.getElementById("snip").addEventListener("click", async () => {
    try {
      const b64 = await invoke("capture_region");
      pendingImage = b64;
      showAttach(b64);
      ta.focus();
    } catch (e) {
      // отменено — тихо игнорируем
    }
  });
  document.getElementById("attach-x").addEventListener("click", clearAttach);

  // ⚙ — панель правил подтверждений
  const panel = document.getElementById("rules-panel");
  document.getElementById("gear").addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) renderRules();
  });
  document.getElementById("rules-close").addEventListener("click", () => { panel.hidden = true; });

  // 🆕 — новая локальная сессия (глобальная память сохраняется)
  document.getElementById("newsess").addEventListener("click", newSession);
  document.getElementById("rules-add").addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = document.getElementById("rules-input");
    const v = inp.value.trim();
    if (v) { addRule(v); inp.value = ""; renderRules(); }
  });

  ta.focus();
});
