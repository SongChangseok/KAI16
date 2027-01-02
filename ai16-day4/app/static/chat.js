import { el, errorText, getConfig, markdown, post } from "./common.js";

const $ = (id) => document.getElementById(id);
const PREFIX = "session:";
const EXAMPLES = [
  "챗봇 화면을 좀 더 쓰기 편하게 바꾸고 싶어",
  "할 일 관리 앱을 만들고 싶은데 어떻게 요청하지?",
  "로그인 오류를 고쳐 달라고 하고 싶어",
];

let config;
const sessions = new Map();
const running = new Map(); // 대화 id -> { controller, text }
let current;

const byRecent = () => [...sessions.values()].sort((a, b) => b.updated - a.updated);

function save(session) {
  if (!sessions.has(session.id)) return; // 응답 중 삭제된 대화는 되살리지 않는다
  try {
    localStorage.setItem(PREFIX + session.id, JSON.stringify(session));
  } catch {
    session.error = "브라우저 저장 공간이 부족해 이 대화를 저장하지 못했습니다.";
  }
}

function load() {
  for (const key of Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))) {
    try {
      const s = JSON.parse(localStorage.getItem(key));
      if (!s.id || !Array.isArray(s.messages)) continue;
      // 응답을 받기 전에 새로고침했다면 질문을 입력 칸으로 되돌린다.
      if (s.messages.at(-1)?.role === "user") restore(s);
      if (!config.models.includes(s.model)) s.model = config.models[0];
      sessions.set(s.id, s);
    } catch { /* 손상된 항목은 건너뛴다 */ }
  }
}

function restore(session) {
  const text = session.messages.pop().content;
  session.draft = session.draft ? `${text}\n\n${session.draft}` : text;
}

function create() {
  const blank = byRecent().find((s) => !s.messages.length && !s.draft && !running.has(s.id));
  const session = blank || {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    title: "새 대화", messages: [], draft: "", error: "", updated: Date.now(),
    model: current?.model || config.models[0],
  };
  sessions.set(session.id, session);
  save(session);
  open(session);
}

function open(session) {
  current = session;
  localStorage.setItem("current", session.id);
  $("input").value = session.draft || "";
  $("model").value = session.model;
  $("search").checked = session.search === true;
  toggleMenu(false);
  render();
  $("log").scrollTop = $("log").scrollHeight;
  $("input").focus();
}

function toggleMenu(show) {
  $("side").classList.toggle("open", show);
  $("menu").setAttribute("aria-expanded", show);
}

function rename(session) {
  const title = prompt("대화 이름", session.title)?.trim();
  if (!title) return;
  session.title = title.slice(0, 60);
  save(session);
  renderList();
}

function remove(session) {
  if (!confirm(`'${session.title}' 대화를 삭제할까요? 되돌릴 수 없습니다.`)) return;
  sessions.delete(session.id);
  localStorage.removeItem(PREFIX + session.id);
  running.get(session.id)?.controller.abort();
  if (session !== current) return renderList();
  const next = byRecent()[0];
  next ? open(next) : create();
}

function renderList() {
  $("sessions").replaceChildren(...byRecent().map((s) => {
    const openButton = el("button", { type: "button", className: "open", title: s.title,
      textContent: (running.has(s.id) ? "… " : "") + s.title, onclick: () => open(s) });
    if (s === current) openButton.setAttribute("aria-current", "true");
    const edit = el("button", { type: "button", textContent: "이름", onclick: () => rename(s) });
    edit.setAttribute("aria-label", `${s.title} 이름 바꾸기`);
    const del = el("button", { type: "button", textContent: "삭제", onclick: () => remove(s) });
    del.setAttribute("aria-label", `${s.title} 삭제`);
    return el("li", { className: s === current ? "current" : "" }, openButton, edit, del);
  }));
}

// 모델의 말이 아니라 API가 돌려준 기록만 보여 준다.
function searchInfo({ count, sources }) {
  const status = count == null ? "확인 불가 (API 응답에 검색 기록 없음)"
    : count === 0 ? "검색하지 않음 (0회)" : `검색함 (${count}회)`;
  const box = el("div", { className: "search" }, el("p", { textContent: `웹 검색: ${status}` }));
  const links = sources.filter((s) => /^https?:\/\//i.test(s.url));
  if (links.length) {
    box.append(el("p", { textContent: "API가 돌려준 출처" }), el("ul", {}, ...links.map((s) =>
      el("li", {}, el("a", { href: s.url, title: s.url, textContent: s.title, target: "_blank", rel: "noopener noreferrer" })))));
  } else if (count) box.append(el("p", { className: "muted", textContent: "API가 돌려준 출처 링크가 없습니다." }));
  return box;
}

function bubble(message) {
  if (message.role === "user") {
    return el("div", { className: "user" }, el("div", { className: "body", textContent: message.content }));
  }
  const node = el("div", {}, el("div", { className: "muted", textContent: message.model }), markdown(message.content));
  if (message.search) node.append(searchInfo(message.search));
  return node;
}

function empty() {
  return el("div", { className: "empty" },
    el("h2", { textContent: "막연한 생각을 Claude Code 요청문으로 정리해 드립니다" }),
    el("p", { textContent: "떠오르는 대로 적어 주세요. 필요한 것만 되묻고, 바꿀 부분과 유지할 부분을 나눠 정리합니다." }),
    ...EXAMPLES.map((text) => el("button", { type: "button", textContent: text, onclick: () => {
      $("input").value = current.draft = text;
      $("input").focus();
    } })));
}

function renderLive() {
  const job = running.get(current.id);
  const live = $("live");
  if (!job || !live) return;
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  live.replaceChildren(el("div", { className: "muted", textContent: job.model }),
    job.text ? markdown(job.text) : el("p", { className: "muted", textContent: "답변을 준비하고 있습니다…" }));
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function render() {
  renderList();
  const busy = running.has(current.id);
  $("log").replaceChildren(...(current.messages.length ? current.messages.map(bubble) : [empty()]));
  if (busy) $("log").append(el("div", { id: "live" }));
  renderLive();
  $("send").textContent = busy ? "중지" : "보내기";
  $("model").disabled = $("search").disabled = busy;
  $("error").textContent = current.error || "";
  $("error").hidden = !current.error;
}

async function readStream(res, onText, onSearch) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("응답이 중간에 끊겼습니다. 다시 시도해 주세요.");
    buffer += value;
    const events = buffer.split("\n\n");
    buffer = events.pop();
    for (const raw of events) {
      const event = JSON.parse(raw.replace(/^data: /, ""));
      if (event.type === "delta") onText(event.text);
      else if (event.type === "search") onSearch(event.search);
      else if (event.type === "error") throw new Error(event.message);
      else if (event.type === "done") return;
    }
  }
}

async function send() {
  const session = current;
  const text = $("input").value.trim();
  if (!text || running.has(session.id)) return;
  if (!session.messages.length && session.title === "새 대화") session.title = text.replace(/\s+/g, " ").slice(0, 30);
  session.messages.push({ role: "user", content: text });
  Object.assign(session, { draft: "", error: "", updated: Date.now() });
  $("input").value = "";
  const stream = $("stream").checked;
  const job = { controller: new AbortController(), text: "", model: session.model,
    search: session.search === true ? { count: null, sources: [] } : null };
  running.set(session.id, job);
  save(session);
  render();
  $("log").scrollTop = $("log").scrollHeight;

  let frame = 0;
  const update = (part) => {
    job.text += part;
    frame ||= requestAnimationFrame(() => { frame = 0; renderLive(); });
  };
  const finish = (suffix = "") =>
    session.messages.push({ role: "assistant", content: job.text + suffix, model: job.model, search: job.search });
  try {
    const messages = session.messages.map(({ role, content }) => ({ role, content }));
    const res = await post("/api/chat", { model: job.model, messages, stream, search: !!job.search }, job.controller.signal);
    if (stream) await readStream(res, update, (found) => { job.search = found; });
    else {
      const data = await res.json();
      job.text = data.text;
      job.search = data.search;
    }
    finish();
  } catch (err) {
    if (err.name === "AbortError" && job.text) finish("\n\n(사용자가 중지했습니다.)");
    else {
      restore(session); // 실패한 질문은 입력 칸으로 돌려 다시 보낼 수 있게 한다
      if (err.name !== "AbortError") session.error = errorText(err);
    }
  } finally {
    running.delete(session.id);
    save(session);
    if (session === current) {
      $("input").value = session.draft;
      render();
      $("log").scrollTop = $("log").scrollHeight;
    } else renderList();
  }
}

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const job = running.get(current.id);
  job ? job.controller.abort() : send();
};
$("input").onkeydown = (e) => {
  // 한글 조합을 확정하는 Enter는 전송으로 처리하지 않는다.
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  send();
};
$("input").oninput = () => { current.draft = $("input").value; save(current); };
$("model").onchange = () => { current.model = $("model").value; save(current); };
$("search").onchange = () => { current.search = $("search").checked; save(current); };
$("stream").onchange = () => localStorage.setItem("stream", $("stream").checked);
$("new").onclick = create;
$("menu").onclick = () => toggleMenu(!$("side").classList.contains("open"));

try {
  config = await getConfig();
  $("model").append(...config.models.map((m) => el("option", { value: m, textContent: m })));
  $("mock").hidden = !config.mock;
  $("compare").hidden = !config.compare;
  $("stream").checked = localStorage.getItem("stream") !== "false";
  load();
  const last = sessions.get(localStorage.getItem("current")) || byRecent()[0];
  last ? open(last) : create();
} catch (err) {
  $("error").textContent = errorText(err);
  $("error").hidden = false;
  $("send").disabled = $("new").disabled = true;
}
