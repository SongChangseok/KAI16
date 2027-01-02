import { codeBlock, copyButton, el, errorText, getConfig, icon, isCode, markdown, post } from "./common.js";

const $ = (id) => document.getElementById(id);
const PREFIX = "session:";
const EXAMPLES = ["할 일 관리 앱을 만들고 싶어", "챗봇 화면을 더 쓰기 편하게 바꾸고 싶어", "로그인이 자꾸 풀리는 오류를 고치고 싶어"];
const POLISH = ["더 짧게 줄여 줘", "더 구체적으로 써 줘", "빠진 내용이 있는지 봐 줘"];
const SECTION = /^(?:#+\s*|\*\*)?(목표|바꿀 부분|만들 것|유지할 부분|제약 조건|가정|완료 확인 방법)(?:\*\*)?\s*(?:[:：]\s*(.*))?$/;
const touch = matchMedia("(pointer: coarse)");

const sessions = new Map();
const running = new Map(); // 대화 id -> { controller, text, search }
let current = null;        // 작업 화면에 연 대화. 시작 화면이면 null
let picked = null;         // 고른 요청문 버전. null이면 항상 최신

/* ── 저장 ── */
const byRecent = () => [...sessions.values()].sort((a, b) => b.updated - a.updated);

function save(session) {
  if (!sessions.has(session.id)) return; // 응답 중 삭제된 대화는 되살리지 않는다
  try {
    localStorage.setItem(PREFIX + session.id, JSON.stringify(session));
  } catch {
    session.error = "브라우저 저장 공간이 부족해서 저장하지 못했어요. 안 쓰는 요청문을 지우면 다시 저장할 수 있어요.";
  }
}

function load() {
  for (const key of Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))) {
    try {
      const s = JSON.parse(localStorage.getItem(key));
      if (!s.id || !Array.isArray(s.messages)) continue;
      // 응답을 받기 전에 새로고침했다면 질문을 입력 칸으로 되돌린다.
      if (s.messages.at(-1)?.role === "user") restore(s);
      if (s.messages.length || s.draft) sessions.set(s.id, s);
    } catch { /* 손상된 항목은 건너뛴다 */ }
  }
}

function restore(session) {
  const text = session.messages.pop().content;
  session.draft = session.draft ? `${text}\n\n${session.draft}` : text;
}

/* ── 화면 이동: 주소로 나눠 브라우저의 뒤로 가기가 그대로 통한다 ── */
function route() {
  current = sessions.get(location.hash.match(/^#\/w\/(.+)$/)?.[1]) || null;
  picked = null;
  $("home").hidden = Boolean(current);
  $("work").hidden = !current;
  if (!current) {
    document.title = "프롬프트 제작기";
    renderHome();
    if (!touch.matches) $("idea").focus();
    return;
  }
  showTab("talk");
  setInput(current.draft || "");
  render();
  toBottom();
  $("sheet").scrollTop = 0;
  if (!touch.matches) (document.querySelector(".ask input") || $("input")).focus({ preventScroll: true });
}

function showTab(name) {
  $("work").dataset.tab = name;
  for (const b of $("tabs").children) b.setAttribute("aria-pressed", b.dataset.tab === name);
}

/* ── 시작 화면 ── */
// 답변 하나에서 요청문만 꺼낸다. 화면에 그리는 것과 같은 해석기를 쓴다.
function requestsIn(text, live = false) {
  const found = [];
  markdown(text, live, (body, lang, writing) => {
    if (!isCode(lang)) found.push({ text: body, writing });
    return "";
  });
  return found;
}
const versionsOf = (session) => session.messages.flatMap((m) => m.role === "assistant" ? requestsIn(m.content) : []);

function stateOf(session, versions) {
  if (running.has(session.id)) return ["쓰고 있어요", ""];
  if (versions.length) return ["요청문 완성", "done"];
  if (session.messages.at(-1)?.stopped) return ["멈췄어요", ""];
  return session.messages.length ? ["답을 기다려요", ""] : ["보내기 전", ""];
}

function when(time) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(time).setHours(0, 0, 0, 0)) / 864e5);
  if (days < 1) return "오늘";
  return days < 2 ? "어제" : days < 8 ? `${days}일 전` : new Date(time).toLocaleDateString("ko", { year: "numeric", month: "long", day: "numeric" });
}

function card(session) {
  const versions = versionsOf(session);
  const [state, tone] = stateOf(session, versions);
  const preview = (versions.at(-1)?.text || session.messages.at(-1)?.content || session.draft || "")
    .split("\n").map((line) => { const head = SECTION.exec(line.trim()); return (head ? head[2] || "" : line).replace(/^\s*-\s+|[*`#]/g, "").trim(); })
    .filter(Boolean).slice(0, 2).join(" ");
  const more = el("button", { type: "button", className: "iconbtn", onclick: () => openMenu(more, session) }, icon("more", "s"));
  more.setAttribute("aria-label", `${session.title} 관리`);
  more.setAttribute("aria-haspopup", "true");
  return el("li", {},
    el("a", { href: `#/w/${session.id}` }, el("span", { className: `badge ${tone}`, textContent: state }),
      el("strong", { textContent: session.title }), el("p", { textContent: preview }),
      el("time", { textContent: when(session.updated) + (versions.length > 1 ? ` · 버전 ${versions.length}개` : "") })), more);
}

function renderHome() {
  const words = $("filter").value.trim().toLowerCase();
  const found = byRecent().filter((s) => !words ||
    [s.title, s.draft, ...s.messages.map((m) => m.content)].some((text) => text?.toLowerCase().includes(words)));
  $("works").hidden = !sessions.size;
  $("cards").replaceChildren(...found.map(card));
  $("none").hidden = found.length > 0;
  $("go").disabled = !$("idea").value.trim();
}

function setIdea(text) {
  $("idea").value = text;
  localStorage.setItem("idea", text);
  fit($("idea"));
  $("go").disabled = !text.trim();
}

function start() {
  const text = $("idea").value.trim();
  if (!text) return;
  const session = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    title: text.replace(/\s+/g, " ").slice(0, 30), messages: [], draft: "", error: "", updated: Date.now(),
  };
  sessions.set(session.id, session);
  setIdea("");
  send(session, text);
  location.hash = `#/w/${session.id}`;
}

/* ── 이름 바꾸기와 삭제 ── */
let target;
function openMenu(button, session) {
  target = session;
  const menu = $("session-menu");
  menu.showPopover();
  const at = button.getBoundingClientRect(), { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(at.right - width, innerWidth - width - 8))}px`;
  menu.style.top = `${at.bottom + height + 12 > innerHeight ? at.top - height - 4 : at.bottom + 4}px`;
  $("menu-rename").focus();
}

function ask(dialog) {
  $("session-menu").hidePopover();
  dialog.returnValue = "";
  dialog.showModal();
}

function rename() {
  const title = $("rename-input").value.trim();
  if (!title) return;
  target.title = title.slice(0, 60);
  save(target);
  current ? renderTitle() : renderHome();
}

function remove() {
  sessions.delete(target.id);
  localStorage.removeItem(PREFIX + target.id);
  running.get(target.id)?.controller.abort();
  current ? location.hash = "#/" : renderHome();
}

/* ── 작업 화면: 대화 ── */
function fit(input) {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

function setInput(text) {
  $("input").value = text;
  fit($("input"));
}

function suggest(text) { // 바로 보내지 않고 입력창에 넣어, 고쳐서 보낼 수 있게 한다
  const draft = $("input").value.trim();
  showTab("talk");
  setInput(draft ? `${draft}\n${text}` : text);
  current.draft = $("input").value;
  save(current);
  $("send").disabled = running.has(current.id) ? false : !current.draft.trim();
  $("input").focus();
}

// 모델의 말이 아니라 API가 돌려준 기록만 보여 준다.
function searchInfo({ count, sources }) {
  const text = count == null ? "웹 검색 확인 불가 (기록 없음)" : count === 0 ? "웹 검색 안 함" : `웹 검색 ${count}회`;
  const links = sources.filter((s) => /^https?:\/\//i.test(s.url));
  if (!links.length) return el("span", { className: "fact" }, icon("globe", "xs"), count ? `${text} · 출처 링크 없음` : text);
  return el("details", { ontoggle: (e) => { if (e.target.open) e.target.scrollIntoView({ block: "nearest" }); } },
    el("summary", {}, icon("globe", "xs"), `${text} · 출처 ${links.length}개`, icon("chevron", "xs")),
    el("ul", { className: "sources" }, ...links.map((s) => el("li", {},
      el("a", { href: s.url, title: s.url, target: "_blank", rel: "noopener noreferrer" },
        s.title, el("small", { textContent: new URL(s.url).hostname }))))));
}

// 대화에서는 요청문 본문 대신 오른쪽 문서로 가는 바로가기를 그린다. counter는 버전 번호를 잇는다.
function talkMarkdown(text, live, counter) {
  return markdown(text, live, (body, lang, writing) => {
    if (isCode(lang)) return codeBlock(body, lang, writing);
    const index = counter.n++;
    const link = el("button", { type: "button", className: "link", onclick: () => { picked = index; renderDoc(); showTab("doc"); } },
      icon("doc"), el("span", {}, `${index + 1}번째 요청문`, el("small", { textContent: writing ? "쓰고 있어요" : "눌러서 보기" })), icon("right", "s"));
    link.dataset.version = index;
    if (writing) link.dataset.writing = "1";
    return link;
  });
}

// 번호가 붙은 질문마다 답 칸을 단다. 질문을 찾지 못하면 아무것도 바꾸지 않는다.
function addAnswerFields(node, session) {
  const items = [...node.querySelectorAll(".md ol > li")].filter((li) => li.textContent.includes("?"));
  if (!items.length) return;
  node.classList.add("asking");
  const answers = session.answers ||= {};
  const button = el("button", { type: "button", className: "primary reply" });
  const label = () => { button.textContent = items.some((_, i) => answers[i]?.trim()) ? "답변 보내기" : "추천대로 만들기"; };
  const questions = items.map((li) => {
    const text = li.textContent;
    return `${li.parentNode.start + [...li.parentNode.children].indexOf(li)}. ${text.slice(0, text.indexOf("?") + 1)}`;
  });
  const fields = items.map((li, i) => {
    const input = el("input", { value: answers[i] || "", maxLength: 2000, autocomplete: "off", placeholder: "비워 두면 추천대로 할게요",
      oninput: () => { answers[i] = input.value; label(); save(session); },
      onkeydown: (e) => {
        if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        (fields[i + 1] || button).focus();
      } });
    input.setAttribute("aria-label", `${questions[i]} 답변`);
    li.classList.add("ask");
    li.append(input);
    return input;
  });
  button.onclick = () => send(session, fields.every((f) => !f.value.trim()) ? "추천대로 해 줘"
    : questions.map((q, i) => `${q}\n${fields[i].value.trim() || "추천대로 해 줘"}`).join("\n\n"));
  label();
  node.append(button);
}

function bubble(message, counter, last) {
  if (message.role === "user") {
    return el("div", { className: "user" }, el("span", { className: "sr", textContent: "내 말" }),
      el("div", { className: "body", textContent: message.content }));
  }
  const before = counter.n;
  const node = el("div", { className: "answer" }, el("span", { className: "sr", textContent: "답변" }), talkMarkdown(message.content, false, counter));
  if (message.stopped) node.append(el("p", { className: "note", textContent: "여기서 멈췄어요. 이어서 받고 싶으면 “계속해 줘”라고 보내 주세요." }));
  else if (last && counter.n === before) addAnswerFields(node, current);
  const meta = el("div", { className: "meta" }, copyButton(message.content, "답변 전체 복사", "xs"));
  if (message.search) meta.append(searchInfo(message.search));
  node.append(meta);
  return node;
}

const near = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
const showDown = () => { $("down").hidden = near($("log")); };
const toBottom = () => { $("log").scrollTop = $("log").scrollHeight; showDown(); };

function renderLive() {
  const job = running.get(current?.id);
  const live = $("live");
  if (!job || !live) return;
  const follow = near($("log"));
  live.replaceChildren(job.text ? talkMarkdown(job.text, true, { n: versionsOf(current).length })
    : el("p", { className: "waiting" }, el("span", { className: "loader" }), "생각을 정리하고 있어요"));
  renderDoc();
  follow ? toBottom() : showDown();
}

/* ── 작업 화면: 요청문 문서 ── */
// 정해진 항목 이름을 만나면 구역을 나눈다. 글자는 빠뜨리지 않고, 복사는 늘 원문으로 한다.
function sheet(text) {
  const parts = [];
  let box = null, list = null;
  const open = (title) => {
    box = el("section");
    if (title) box.append(el("h3", {}, title, ...(title === "가정" ? [el("small", { textContent: "제가 정한 내용이에요. 맞는지 확인해 주세요" })] : [])));
    list = null;
    parts.push(box);
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) { list = null; continue; }
    const head = SECTION.exec(line.trim());
    if (head) {
      open(head[1]);
      if (head[2]) box.append(el("p", { textContent: head[2] }));
      continue;
    }
    if (!box) open();
    const item = line.match(/^(\s*)[-*]\s+(.*)/);
    if (item) {
      if (!list) box.append(list = el("ul"));
      list.append(el("li", { className: item[1].length > 1 ? "sub" : "", textContent: item[2] }));
    } else {
      list = null;
      box.append(el("p", { textContent: line }));
    }
  }
  return parts;
}

let drawn = ""; // 같은 내용을 다시 그려 복사 안내나 스크롤이 사라지지 않게 한다
function renderDoc() {
  const job = running.get(current.id);
  const versions = [...versionsOf(current), ...(job ? requestsIn(job.text, true) : [])];
  $("work").classList.toggle("has-doc", versions.length > 0);
  if (!versions.length) { drawn = ""; return showTab("talk"); }
  const index = Math.min(picked ?? Infinity, versions.length - 1);
  const { text, writing } = versions[index];
  for (const link of document.querySelectorAll(".link")) {
    const shown = Number(link.dataset.version) === index;
    link.setAttribute("aria-pressed", shown);
    if (!link.dataset.writing) link.querySelector("small").textContent = shown ? "지금 보는 요청문이에요" : "눌러서 보기";
  }
  const key = JSON.stringify([current.id, index, versions.length, text, writing, Boolean(job)]);
  if (key === drawn) return;
  drawn = key;
  $("versions").hidden = versions.length < 2;
  $("versions").replaceChildren(...versions.map((_, i) => {
    const b = el("button", { type: "button", textContent: `${i + 1}번째`, onclick: () => { picked = i; renderDoc(); $("sheet").scrollTop = 0; } });
    b.setAttribute("aria-pressed", i === index);
    return b;
  }));
  const follow = writing && near($("sheet"));
  $("sheet").replaceChildren(...sheet(text));
  if (follow) $("sheet").scrollTop = $("sheet").scrollHeight;
  $("polish").hidden = Boolean(job);
  $("copy-slot").replaceChildren(writing
    ? el("p", { className: "waiting" }, el("span", { className: "loader" }), "요청문을 쓰고 있어요") : copyButton(text, "요청문 복사하기"));
}

function renderTitle() {
  $("title").textContent = current.title;
  document.title = `${current.title} - 프롬프트 제작기`;
}

function render() {
  renderTitle();
  const busy = running.has(current.id);
  const counter = { n: 0 };
  $("log").replaceChildren(...current.messages.map((m, i, all) => bubble(m, counter, !busy && i === all.length - 1)));
  if (busy) $("log").append(el("div", { id: "live", className: "answer" }));
  else if (!current.messages.length) $("log").append(el("p", { className: "note", textContent: "아직 보내지 않은 내용이 아래 입력창에 있어요." }));
  $("input").placeholder = $("log").querySelector(".ask") ? "답 칸 대신 여기에 편하게 적어도 돼요" : current.messages.length ? "더 바라는 점을 적어 주세요" : "하고 싶은 일을 적어 주세요";
  $("send").textContent = busy ? "멈추기" : "보내기";
  $("send").classList.toggle("stop", busy);
  $("send").disabled = !busy && !$("input").value.trim();
  $("error-text").textContent = current.error || "";
  $("error").hidden = !current.error;
  $("retry").hidden = !current.failed;
  renderDoc();
  renderLive();
  showDown();
}

/* ── 보내기 ── */
async function readStream(res, onText, onSearch) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("답변이 중간에 끊겼어요. 다시 보내 주세요.");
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

async function send(session, text) {
  if (!text || running.has(session.id)) return;
  const kept = { draft: text === session.draft?.trim() ? "" : session.draft, answers: session.answers };
  session.messages.push({ role: "user", content: text });
  Object.assign(session, { draft: kept.draft, answers: null, error: "", failed: false, updated: Date.now() });
  const job = { controller: new AbortController(), text: "", search: { count: null, sources: [] } };
  running.set(session.id, job);
  save(session);
  if (session === current) {
    picked = null;
    setInput(session.draft);
    render();
    toBottom();
  }
  $("status").textContent = "답변을 쓰고 있어요";

  let frame = 0;
  const update = (part) => {
    job.text += part;
    frame ||= requestAnimationFrame(() => { frame = 0; renderLive(); });
  };
  // 멈춤 표시는 본문에 섞지 않는다. 섞으면 요청문과 함께 복사된다.
  const finish = (stopped = false) =>
    session.messages.push({ role: "assistant", content: job.text, search: stopped ? null : job.search, stopped });
  try {
    const messages = session.messages.map(({ role, content }) => ({ role, content }));
    const res = await post("/api/chat", { messages }, job.controller.signal);
    await readStream(res, update, (found) => { job.search = found; });
    finish();
  } catch (err) {
    if (err.name === "AbortError" && job.text) finish(true);
    else {
      restore(session); // 실패한 질문은 입력 칸으로 돌려 다시 보낼 수 있게 한다
      if (err.name !== "AbortError") Object.assign(session, { error: errorText(err), failed: true });
    }
  } finally {
    running.delete(session.id);
    session.updated = Date.now();
    save(session);
    if (session === current) {
      const follow = near($("log")), top = $("log").scrollTop;
      setInput(session.draft);
      render();
      if (follow) toBottom();
      else $("log").scrollTop = top; // 위쪽을 읽고 있었다면 그 자리를 지킨다
      $("status").textContent = session.error ? "" : "답변이 도착했어요";
    } else if (!current) renderHome();
  }
}

/* ── 연결 ── */
const isSend = (e) => e.key === "Enter" && !e.isComposing && e.keyCode !== 229; // 한글 조합을 확정하는 Enter는 뺀다

$("start").onsubmit = (e) => { e.preventDefault(); start(); };
$("idea").oninput = () => setIdea($("idea").value);
$("idea").onkeydown = (e) => { // 길게 적는 곳이라 Enter는 줄바꿈으로 둔다
  if (isSend(e) && (e.metaKey || e.ctrlKey)) { e.preventDefault(); start(); }
};
$("examples").append(...EXAMPLES.map((text) => el("button", { type: "button", textContent: text, onclick: () => {
  const draft = $("idea").value.trim();
  setIdea(!draft || EXAMPLES.includes(draft) ? text : `${draft}\n${text}`); // 적던 글은 지우지 않는다
  $("idea").focus();
} })));
$("filter").oninput = renderHome;

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const job = running.get(current.id);
  job ? job.controller.abort() : send(current, $("input").value.trim());
};
$("input").onkeydown = (e) => { // 휴대폰에서는 Enter로 줄을 바꾼다
  if (!isSend(e) || e.shiftKey || touch.matches) return;
  e.preventDefault();
  send(current, $("input").value.trim());
};
$("input").oninput = () => {
  current.draft = $("input").value;
  if (current.failed) { // 고쳐 쓰기 시작하면 지난 오류는 치운다
    Object.assign(current, { error: "", failed: false });
    $("error").hidden = true;
  }
  fit($("input"));
  if (!running.has(current.id)) $("send").disabled = !current.draft.trim();
  save(current);
};
$("retry").onclick = () => send(current, $("input").value.trim());
$("log").addEventListener("scroll", showDown, { passive: true });
$("down").onclick = toBottom;
for (const b of $("tabs").children) b.onclick = () => showTab(b.dataset.tab);
$("polish").append(...POLISH.map((text) => el("button", { type: "button", textContent: text, onclick: () => suggest(text) })));

$("more").onclick = () => openMenu($("more"), current);
$("menu-rename").onclick = () => { $("rename-input").value = target.title; ask($("rename")); $("rename-input").select(); };
$("menu-delete").onclick = () => {
  $("remove-text").textContent = `‘${target.title}’의 대화와 요청문이 모두 사라지고, 되돌릴 수 없어요.`;
  ask($("remove"));
};
$("rename").onclose = () => { if ($("rename").returnValue === "ok") rename(); };
$("remove").onclose = () => { if ($("remove").returnValue === "ok") remove(); };
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.querySelector("[data-close]").onclick = () => dialog.close("");
  dialog.onclick = (e) => { if (e.target === dialog) dialog.close(""); }; // 바깥을 누르면 닫는다
}
for (const node of document.querySelectorAll("[data-icon]")) node.append(icon(node.dataset.icon, node.closest(".search, .menu") ? "s" : ""));

try {
  const config = await getConfig();
  for (const badge of document.querySelectorAll(".mock")) badge.hidden = !config.mock;
  $("compare").hidden = !config.compare;
  load();
  addEventListener("hashchange", route);
  route();
  setIdea(localStorage.getItem("idea") || "");
} catch (err) {
  $("home").hidden = false;
  $("home-error").textContent = errorText(err);
  $("home-error").hidden = false;
  for (const id of ["idea", "go"]) $(id).disabled = true;
}
