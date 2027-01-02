const { marked, DOMPurify } = window;
const $ = (id) => document.getElementById(id);

const SESSION_PREFIX = "chatbot:session:";
const SETTINGS_KEY = "chatbot:settings";
const ACTIVE_KEY = "chatbot:active";
const PARAMS = ["temperature", "top_k", "top_p", "max_tokens"];
const DEFAULTS = { stream: true, temperature: 1, top_k: 0, top_p: 1, max_tokens: 2048 };

// ── 저장소 ───────────────────────────────────────────────────────────
// 세션마다 키를 따로 써서 여러 탭이 서로의 대화를 덮어쓰지 않게 한다.

function readJSON(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    showToast("브라우저 저장 공간이 부족해 저장하지 못했습니다.");
  }
}

function loadSessions() {
  const found = new Map();
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(SESSION_PREFIX)) continue;
      const session = readJSON(key);
      if (session?.id && Array.isArray(session.messages)) found.set(session.id, session);
    }
  } catch {
    // 저장소를 쓸 수 없는 환경에서는 새로고침 전까지만 대화가 유지된다.
  }
  return found;
}

const saveSession = (session) => {
  if (sessions.get(session.id) === session && session.messages.length) {
    writeJSON(SESSION_PREFIX + session.id, session);
  }
};

// ── 상태 ─────────────────────────────────────────────────────────────

let sessions = loadSessions();
let models = [];
let settings = { ...DEFAULTS, ...readJSON(SETTINGS_KEY) };
const running = new Map(); // 세션 id → 진행 중인 요청의 AbortController
let active = sessions.get(readJSON(ACTIVE_KEY)) ?? sortedSessions()[0] ?? createSession();

function createSession() {
  const session = { id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`, title: "새 대화", updatedAt: Date.now(), messages: [] };
  sessions.set(session.id, session);
  return session;
}

function sortedSessions() {
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

const currentModel = () => models.find((m) => m.id === settings.model);

// ── 세션 ─────────────────────────────────────────────────────────────

function openSession(session) {
  active = session;
  writeJSON(ACTIVE_KEY, session.id);
  renderSessions();
  renderMessages();
  updateComposer();
}

function newSession() {
  // 비어 있는 대화가 이미 있으면 그대로 다시 쓴다.
  const blank = [...sessions.values()].find((s) => !s.messages.length);
  if (blank) blank.updatedAt = Date.now();
  openSession(blank ?? createSession());
  closePanels();
  $("input").focus();
}

function deleteSession(session) {
  running.get(session.id)?.abort();
  sessions.delete(session.id);
  localStorage.removeItem(SESSION_PREFIX + session.id);
  if (active === session) openSession(sortedSessions()[0] ?? createSession());
  else renderSessions();
  $("new-chat").focus();
  if (!session.messages.length) return;
  showToast("대화를 삭제했습니다.", () => {
    sessions.set(session.id, session);
    saveSession(session);
    openSession(session);
  });
}

function renderSessions() {
  $("session-list").replaceChildren(
    ...sortedSessions().map((session) => {
      const item = document.createElement("li");
      item.classList.toggle("active", session === active);

      const open = element("button", "session-open", session.title);
      open.type = "button";
      open.title = session.title;
      if (session === active) open.setAttribute("aria-current", "true");
      open.addEventListener("click", () => {
        openSession(session);
        closePanels();
      });

      const remove = element("button", "session-delete", "삭제");
      remove.type = "button";
      remove.setAttribute("aria-label", `${session.title} 삭제`);
      remove.addEventListener("click", () => deleteSession(session));

      item.append(open, remove);
      return item;
    }),
  );
}

// ── 메시지 ───────────────────────────────────────────────────────────

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

function renderMarkdown(target, text) {
  target.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), {
    FORBID_TAGS: ["style", "form", "button", "textarea", "select"],
    FORBID_ATTR: ["style", "class", "id"],
  });
}

function noteFor(message) {
  if (message.error) return message.error;
  if (message.stopped) return "응답을 중지했습니다.";
  if (message.finishReason === "length") return "최대 출력 토큰에 도달해 답변이 잘렸습니다. 설정에서 값을 늘릴 수 있습니다.";
  if (message.finishReason === "content_filter") return "콘텐츠 필터 때문에 답변이 중단됐습니다.";
  if (!message.content) return "모델이 빈 답변을 보냈습니다.";
  return "";
}

function messageNode(message, isLast) {
  if (message.role === "user") return element("div", "message user", message.content);

  const node = element("article", "message assistant");
  node.append(element("div", "message-model", message.modelName));
  const body = element("div", "markdown");
  if (message.content) renderMarkdown(body, message.content);
  node.append(body);

  if (message.pending) {
    if (!message.content) node.append(element("p", "message-note", message.thinking ? "생각하는 중…" : "답변을 기다리는 중…"));
    return node;
  }
  const note = noteFor(message);
  if (note) {
    const line = element("p", `message-note${message.error ? " error" : ""}`, note);
    if (isLast) {
      const retry = element("button", "ghost", "다시 시도");
      retry.type = "button";
      retry.addEventListener("click", () => {
        active.messages.pop();
        generate(active);
        $("input").focus();
      });
      line.append(retry);
    }
    node.append(line);
  }
  return node;
}

function renderMessages() {
  const list = $("messages");
  if (active.messages.length) {
    list.replaceChildren(...active.messages.map((m, i) => messageNode(m, i === active.messages.length - 1)));
  } else {
    const empty = element("div", "empty");
    empty.append(element("h1", "", "무엇이든 물어보세요"), element("p", "", "모델과 응답 설정은 대화 중에도 바꿀 수 있습니다."));
    list.replaceChildren(empty);
  }
  scrollToEnd();
}

const scrollToEnd = () => ($("scroller").scrollTop = $("scroller").scrollHeight);

function renderLast(session) {
  if (session !== active) return;
  const scroller = $("scroller");
  const following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  $("messages").lastElementChild?.replaceWith(messageNode(session.messages.at(-1), true));
  if (following) scrollToEnd();
}

// ── 응답 생성 ────────────────────────────────────────────────────────

function requestBody(session, model) {
  const body = {
    model: model.id,
    stream: settings.stream,
    // 실패하거나 중지돼 내용이 없는 답변은 보내지 않는다.
    messages: session.messages.filter((m) => m.content).map(({ role, content }) => ({ role, content })),
  };
  for (const name of PARAMS) {
    if (model.supports[name]) body[name] = settings[name];
  }
  if (body.max_tokens) body.max_tokens = Math.min(body.max_tokens, model.max_output_tokens);
  return body;
}

async function errorMessage(response) {
  const data = await response.json().catch(() => null);
  if (typeof data?.detail === "string") return data.detail;
  if (response.status === 422) return "요청 형식이 올바르지 않습니다. 설정 값을 확인해 주세요.";
  return "서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.";
}

async function* readEvents(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const events = buffer.split("\n\n");
    buffer = events.pop();
    for (const event of events) {
      if (event.startsWith("data:")) yield JSON.parse(event.slice(5));
    }
  }
}

class ChatError extends Error {}

async function generate(session) {
  const model = currentModel();
  if (!model || running.has(session.id)) return;

  const controller = new AbortController();
  running.set(session.id, controller);
  const body = requestBody(session, model);
  const reply = { role: "assistant", content: "", modelName: model.name, pending: true };
  session.messages.push(reply);
  if (session === active) renderMessages();
  updateComposer();

  let frame = 0;
  const scheduleRender = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      renderLast(session);
    });
  };

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw new ChatError(await errorMessage(response));

    if (body.stream) {
      let finished = false;
      for await (const event of readEvents(response.body)) {
        if (event.type === "delta") reply.content += event.text;
        else if (event.type === "thinking") reply.thinking = true;
        else if (event.type === "error") throw new ChatError(event.message);
        else if (event.type === "done") {
          finished = true;
          reply.finishReason = event.finish_reason;
        }
        scheduleRender();
      }
      if (!finished) throw new ChatError("응답이 중간에 끊겼습니다.");
    } else {
      const data = await response.json();
      reply.content = data.content;
      reply.finishReason = data.finish_reason;
    }
  } catch (error) {
    if (controller.signal.aborted) reply.stopped = true;
    else reply.error = error instanceof ChatError ? error.message : "서버에 연결하지 못했습니다. 네트워크를 확인해 주세요.";
  } finally {
    cancelAnimationFrame(frame);
    delete reply.pending;
    delete reply.thinking;
    running.delete(session.id);
    session.updatedAt = Date.now();
    saveSession(session);
    renderLast(session);
    renderSessions();
    updateComposer();
    if (session === active) $("announcer").textContent = reply.error ?? (reply.stopped ? "응답을 중지했습니다." : "답변이 도착했습니다.");
  }
}

function submit() {
  const text = $("input").value.trim();
  if (!text || !currentModel() || running.has(active.id)) return;
  if (!active.messages.length) active.title = text.replace(/\s+/g, " ").slice(0, 40);
  active.messages.push({ role: "user", content: text });
  active.updatedAt = Date.now();
  saveSession(active);
  writeJSON(ACTIVE_KEY, active.id);
  $("input").value = "";
  resizeInput();
  renderSessions();
  generate(active);
}

// ── 입력창 ───────────────────────────────────────────────────────────

function updateComposer() {
  const busy = running.has(active.id);
  const hadFocus = document.activeElement === $("stop");
  $("send").hidden = busy;
  $("stop").hidden = !busy;
  $("send").disabled = !currentModel() || !$("input").value.trim();
  if (hadFocus && !busy) $("input").focus();
}

function resizeInput() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight + 2}px`;
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  submit();
});
$("input").addEventListener("input", () => {
  resizeInput();
  updateComposer();
});
$("input").addEventListener("keydown", (event) => {
  // 한글 조합을 확정하는 Enter는 전송으로 처리하지 않는다.
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submit();
});
$("stop").addEventListener("click", () => running.get(active.id)?.abort());
$("new-chat").addEventListener("click", newSession);

// ── 설정 ─────────────────────────────────────────────────────────────

function renderSettings() {
  const model = currentModel();
  $("stream").checked = settings.stream;
  if (model) {
    $("max_tokens").max = model.max_output_tokens;
    $("max-tokens-limit").textContent = model.max_output_tokens;
  }
  for (const name of PARAMS) {
    const input = $(name);
    const field = input.closest(".field");
    const supported = Boolean(model?.supports[name]);
    input.value = name === "max_tokens" && model ? Math.min(settings[name], model.max_output_tokens) : settings[name];
    input.disabled = !supported;
    field.classList.toggle("disabled", !supported);
    field.querySelector(".unsupported").hidden = supported || !model;
    const output = field.querySelector("output");
    if (output) output.textContent = Number(input.value).toFixed(name === "top_p" ? 2 : 1);
  }
}

function changeSettings(changes) {
  settings = { ...settings, ...changes };
  writeJSON(SETTINGS_KEY, settings);
  renderSettings();
}

$("stream").addEventListener("change", (event) => changeSettings({ stream: event.target.checked }));
for (const name of PARAMS) {
  const input = $(name);
  // 숫자 칸은 입력이 끝난 뒤에 범위를 맞춰야 타이핑을 방해하지 않는다.
  input.addEventListener(input.type === "range" ? "input" : "change", () => {
    let value = input.value === "" ? DEFAULTS[name] : Number(input.value);
    if (input.type === "number") value = Math.round(value);
    changeSettings({ [name]: Math.min(Math.max(value, Number(input.min)), Number(input.max)) });
  });
}
$("reset").addEventListener("click", () => changeSettings(DEFAULTS));
$("model").addEventListener("change", (event) => changeSettings({ model: event.target.value }));

async function loadModels() {
  const select = $("model");
  try {
    const response = await fetch("/api/models");
    if (!response.ok) throw new Error();
    models = (await response.json()).models;
    select.replaceChildren(...models.map((m) => new Option(m.name, m.id)));
    if (!currentModel()) settings.model = models[0].id;
    select.value = settings.model;
    select.disabled = false;
  } catch {
    models = [];
    select.replaceChildren(new Option("모델을 불러오지 못했습니다. 새로고침해 주세요."));
  }
  renderSettings();
  updateComposer();
}

// ── 툴팁, 서랍, 알림 ─────────────────────────────────────────────────

for (const tip of document.querySelectorAll(".tip")) {
  const restore = () => tip.classList.remove("dismissed");
  tip.addEventListener("mouseenter", restore);
  tip.addEventListener("focus", restore);
  tip.addEventListener("click", () => {
    restore();
    tip.focus(); // Safari는 클릭만으로 버튼에 포커스를 주지 않는다.
  });
}

const panels = [
  [$("sidebar"), $("open-sidebar")],
  [$("settings"), $("open-settings")],
];

function closePanels() {
  for (const [panel, opener] of panels) {
    if (panel.classList.contains("open")) opener.focus();
    panel.classList.remove("open");
    opener.setAttribute("aria-expanded", "false");
  }
  $("backdrop").hidden = true;
}

for (const [panel, opener] of panels) {
  opener.addEventListener("click", () => {
    panel.classList.add("open");
    opener.setAttribute("aria-expanded", "true");
    $("backdrop").hidden = false;
    panel.querySelector("button, input").focus();
  });
}
$("backdrop").addEventListener("click", closePanels);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const tips = [...document.querySelectorAll(".tip:hover, .tip:focus")].filter((t) => !t.classList.contains("dismissed"));
  if (tips.length) tips.forEach((t) => t.classList.add("dismissed"));
  else closePanels();
});

let toastTimer;
function showToast(text, undo) {
  const toast = $("toast");
  const button = toast.querySelector("button");
  toast.querySelector("span").textContent = text;
  button.hidden = !undo;
  button.onclick = () => {
    toast.hidden = true;
    undo();
  };
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.hidden = true), 7000);
}

// ── 시작 ─────────────────────────────────────────────────────────────

// 답변을 받는 도중 창을 닫으면 그때까지 받은 내용을 남긴다.
window.addEventListener("pagehide", () => {
  for (const id of running.keys()) {
    const session = sessions.get(id);
    if (!session) continue;
    const messages = session.messages.map(({ pending, thinking, ...m }) => (pending ? { ...m, stopped: true } : m));
    writeJSON(SESSION_PREFIX + id, { ...session, messages });
  }
});

// 다른 탭에서 바뀐 대화를 반영한다. 이 탭에서 생성 중인 세션은 건드리지 않는다.
window.addEventListener("storage", (event) => {
  if (!event.key?.startsWith(SESSION_PREFIX)) return;
  const id = event.key.slice(SESSION_PREFIX.length);
  if (running.has(id)) return;
  const session = event.newValue && readJSON(event.key);
  if (session) sessions.set(id, session);
  else sessions.delete(id);
  if (active.id === id) openSession(session || sortedSessions()[0] || createSession());
  else renderSessions();
});

renderSessions();
renderMessages();
renderSettings();
resizeInput();
updateComposer();
loadModels();
