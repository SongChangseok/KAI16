import { el, errorText, getConfig, icon, markdown, modelName } from "/static/common.js";

const $ = (id) => document.getElementById(id);
const API = "/api/local/eval";
const PARALLEL = 4;
const UNKNOWN = "확인 불가";

let sets = [];           // 평가셋 목록
let current = null;      // 지금 고른 평가셋
let saved = [];          // 고른 평가셋의 저장된 문항
let prompts = {};
let runs = [];           // 결과 목록(요약)
const selected = new Set();
const loaded = new Map(); // 결과 id -> 전체 내용
let running = false, stopping = false;

async function api(method, path = "", body) {
  const res = await fetch(API + path, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.error || "요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
  return data;
}

function showError(err) {
  $("e-error").textContent = err ? errorText(err) : "";
  $("e-error").hidden = !err;
}

// 브라우저 기본 확인 창 대신 쓴다. 확인을 누르면 true.
function confirmed(text, ok) {
  const dialog = $("confirm");
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = ok;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((done) => { dialog.onclose = () => done(dialog.returnValue === "ok"); });
}

/* 탭과 단계: 한 번에 하나만 보여 준다 */
const STEPS = ["items", "prompt", "run", "results"];
let step = "items";
let stepChosen = false; // 주소나 클릭으로 단계를 고른 적이 있는지

function mark(buttons, key, value) {
  for (const b of buttons) b.dataset[key] === value ? b.setAttribute("aria-current", "true") : b.removeAttribute("aria-current");
}

function go(tab, next = step) {
  step = next;
  mark(document.querySelectorAll("[data-tab]"), "tab", tab);
  mark(document.querySelectorAll("[data-step]"), "step", step);
  for (const name of ["quick", "eval"]) $(`tab-${name}`).hidden = name !== tab;
  for (const name of STEPS) $(`step-${name}`).hidden = name !== step;
  history.replaceState(null, "", tab === "eval" ? `#eval/${step}` : "#quick");
}
for (const b of document.querySelectorAll("[data-tab]")) b.onclick = () => go(b.dataset.tab);
for (const b of document.querySelectorAll("[data-step]")) b.onclick = () => { stepChosen = true; go("eval", b.dataset.step); };
{
  const [tab, saved] = location.hash.slice(1).split("/");
  stepChosen = STEPS.includes(saved);
  go(tab === "eval" ? "eval" : "quick", stepChosen ? saved : "items");
}

/* 평가셋 */
const setName = (run) => sets.find((s) => s.id === run.dataset_id)?.name ?? `${run.dataset_name} (삭제됨)`;
const canLeave = async () => !itemsDirty() || confirmed("저장하지 않은 문항 변경이 사라져요. 계속할까요?", "버리고 계속하기");

function drawSets() {
  $("set").replaceChildren(...sets.map((s) => el("option", { value: s.id, textContent: `${s.name} (${s.items.length}문항)` })));
  $("set").value = current.id;
}

// 고른 평가셋의 문항과 결과로 화면 전체를 바꾼다.
async function openSet(id) {
  current = sets.find((s) => s.id === id) || sets[0];
  saved = current.items;
  localStorage.setItem("eval-set", current.id);
  closeSetForm();
  drawSets();
  openRow = null;
  drawItems();
  at = who = 0;
  pickRuns();
  await drawRuns();
}

let submitSet = null;
function askName(label, ok, value, submit) {
  $("set-form-label").textContent = label;
  $("set-ok").textContent = ok;
  $("set-error").hidden = true;
  $("set-name").value = value;
  submitSet = submit;
  $("set-dialog").showModal();
  $("set-name").focus();
  $("set-name").select();
}
function closeSetForm() { $("set-dialog").close(); submitSet = null; }

async function createSet(name, items) {
  if (!await canLeave()) return;
  const made = await api("POST", "/datasets", { name, items });
  sets.push(made);
  await openSet(made.id);
  go("eval", "items");
}

$("set").onchange = async () => {
  if (await canLeave()) await openSet($("set").value);
  else $("set").value = current.id;
};
$("set-new").onclick = () => askName("새 평가셋 이름", "만들기", "", (name) => createSet(name, []));
$("set-copy").onclick = () => {
  let name = `${current.name.slice(0, 50)} 사본`;
  for (let n = 2; sets.some((s) => s.name === name); n++) name = `${current.name.slice(0, 50)} 사본 ${n}`;
  askName("복제본 이름", "복제", name, (value) => createSet(value, saved));
};
$("set-rename").onclick = () => askName("평가셋 이름", "바꾸기", current.name, async (name) => {
  // 이름만 보낸다. 편집 중인 문항은 그대로 둔다.
  current.name = (await api("PATCH", `/datasets/${current.id}`, { name })).name;
  closeSetForm();
  drawSets();
  await drawRuns();
});
$("set-cancel").onclick = closeSetForm;
$("set-form").onsubmit = async (e) => {
  e.preventDefault();
  if (running || !submitSet) return;
  showError();
  $("set-ok").disabled = true;
  try { await submitSet($("set-name").value.trim()); } catch (err) {
    $("set-error").textContent = errorText(err);
    $("set-error").hidden = false;
  }
  $("set-ok").disabled = false;
};
$("set-delete").onclick = async () => {
  const kept = runs.filter((r) => r.dataset_id === current.id).length;
  if (!await confirmed(`‘${current.name}’ 평가셋과 문항 ${saved.length}개를 삭제할까요? 되돌릴 수 없어요.${kept ? ` 실행 결과 ${kept}개는 남아요.` : ""}`, "삭제하기")) return;
  showError();
  try {
    await api("DELETE", `/datasets/${current.id}`);
    sets = sets.filter((s) => s !== current);
    await openSet(sets[0].id);
  } catch (err) { showError(err); }
};

/* 문항 */
const FIELDS = [["question", "질문", 20000], ["expected", "기대 행동", 5000], ["failure", "실패 기준", 5000]];

const itemRows = () => [...document.querySelectorAll(".item")];
const fieldOf = (row, key) => row.querySelector(`[data-key=${key}]`).value.trim();
let openRow = null; // 지금 편집 중인 문항

function addItem(item = {}) {
  const row = el("div", { className: "item", hidden: true });
  row.dataset.id = item.id || "";
  for (const [key, label, maxLength] of FIELDS) {
    const input = el("textarea", { rows: key === "question" ? 4 : 7, maxLength, value: item[key] || "", oninput: refresh });
    input.dataset.key = key;
    row.append(el("label", {}, el("span", { textContent: label }), input));
  }
  row.append(el("button", { type: "button", className: "text-danger", textContent: "이 문항 삭제", onclick: () => {
    const rows = itemRows(), i = rows.indexOf(row);
    row.remove();
    openItem(rows[i + 1] || rows[i - 1] || addItem());
  } }));
  $("items").append(row);
  return row;
}

function openItem(row) {
  openRow = row;
  for (const r of itemRows()) r.hidden = r !== row;
  refresh();
}

function drawItemList() {
  $("item-list").replaceChildren(...itemRows().map((row, i) => {
    const question = fieldOf(row, "question");
    const b = el("button", { type: "button", onclick: () => openItem(row) },
      el("span", { className: "line", textContent: question.replace(/\s+/g, " ") || "질문을 적어 주세요" }));
    b.prepend(el("span", { className: "no", textContent: i + 1 }));
    if (question && !(fieldOf(row, "expected") && fieldOf(row, "failure"))) b.append(el("span", { className: "muted", textContent: "기준이 비어 있어요" }));
    if (row === openRow) b.setAttribute("aria-current", "true");
    return el("li", {}, b);
  }));
}

function formItems() {
  return itemRows().map((row) => {
    const item = { id: row.dataset.id || null };
    for (const input of row.querySelectorAll("textarea")) item[input.dataset.key] = input.value.trim();
    return item;
  }).filter((i) => i.question || i.expected || i.failure);
}

const strip = (items) => JSON.stringify(items.map(({ id, question, expected, failure }) => [id, question, expected, failure]));
const itemsDirty = () => strip(formItems()) !== strip(saved);
const v2Dirty = () => $("p2").value.trim() !== (prompts.v2 || "");

function drawItems() {
  const at = Math.max(0, itemRows().indexOf(openRow));
  $("items").replaceChildren();
  const rows = (saved.length ? saved : [{}]).map((item) => addItem(item));
  openItem(rows[Math.min(at, rows.length - 1)]);
}

async function saveItems() {
  const items = formItems();
  if (items.some((i) => !i.question)) {
    openItem(itemRows().find((r) => !fieldOf(r, "question") && (fieldOf(r, "expected") || fieldOf(r, "failure"))));
    $("items-state").textContent = "이 문항의 질문을 입력해 주세요.";
    return;
  }
  if (!items.length && saved.length && !await confirmed("이 평가셋의 문항을 모두 지울까요?", "모두 지우기")) return;
  try {
    saved = current.items = (await api("PATCH", `/datasets/${current.id}`, { items })).items;
    drawSets();
    drawItems();
    refresh();
  } catch (err) { $("items-state").textContent = errorText(err); }
}

// 따옴표로 묶인 칸 안의 줄바꿈과 구분자를 지키는 CSV/TSV 읽기
function parseDelimited(text, sep) {
  const rows = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], row = rows.at(-1), last = row.length - 1;
    if (quoted) {
      if (ch !== '"') row[last] += ch;
      else if (text[i + 1] === '"') { row[last] += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && row[last] === "") quoted = true;
    else if (ch === sep) row.push("");
    else if (ch === "\n") rows.push([""]);
    else row[last] += ch;
  }
  return rows;
}

const HEADERS = { question: /^(질문|문항|question)/i, expected: /^(기대|expected)/i, failure: /^(실패|failure|fail)/i };

function parseTable(raw) {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  if (/^[[{]/.test(text)) {
    const data = JSON.parse(text);
    return (Array.isArray(data) ? data : data.items || []).map((entry) => {
      const item = {};
      for (const [key, pattern] of Object.entries(HEADERS)) {
        const name = Object.keys(entry).find((k) => pattern.test(k));
        item[key] = name ? String(entry[name] ?? "").trim() : "";
      }
      return item;
    }).filter((i) => i.question);
  }
  let rows;
  if (text.startsWith("|")) {
    rows = text.split("\n").map((l) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").replace(/<br\s*\/?>/gi, "\n")))
      .filter((r) => !r.every((c) => /^\s*:?-+:?\s*$/.test(c)));
  } else rows = parseDelimited(text, text.includes("\t") ? "\t" : ",");
  rows = rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean));
  const at = {};
  for (const [key, pattern] of Object.entries(HEADERS)) at[key] = rows[0].findIndex((c) => pattern.test(c));
  // 첫 줄에 제목이 두 개 이상 있을 때만 제목 줄로 본다.
  if (Object.values(at).filter((i) => i >= 0).length >= 2 && at.question >= 0) rows.shift();
  else Object.assign(at, { question: 0, expected: 1, failure: 2 });
  return rows.map((r) => ({ question: r[at.question] || "", expected: r[at.expected] || "", failure: r[at.failure] || "" }))
    .filter((i) => i.question);
}

$("item-add").onclick = () => { openItem(addItem()); openRow.querySelector("textarea").focus(); };
$("items-save").onclick = saveItems;
$("paste-add").onclick = () => {
  let items = [];
  try { items = parseTable($("paste").value); } catch { /* 아래에서 안내 */ }
  if (!items.length) { $("paste-state").textContent = "문항을 찾지 못했어요. 형식을 확인해 주세요."; return; }
  for (const row of itemRows()) {
    if (![...row.querySelectorAll("textarea")].some((t) => t.value.trim())) row.remove();
  }
  openItem(items.map((item) => addItem(item))[0]);
  $("paste").value = "";
  $("paste-state").textContent = "";
  $("paste-dialog").close();
  $("items-state").textContent = `${items.length}개를 추가했어요. 내용을 확인하고 저장해 주세요.`;
};

/* 프롬프트 */
$("p2").oninput = refresh;
$("p2-copy").onclick = async () => {
  if ($("p2").value.trim() && !await confirmed("v2에 적힌 내용을 v1으로 바꿀까요?", "바꾸기")) return;
  $("p2").value = prompts.v1;
  refresh();
};
$("p2-save").onclick = async () => {
  if (prompts.v2 && !await confirmed("저장된 v2를 덮어쓸까요? 지난 결과에는 당시 프롬프트가 그대로 남아요.", "덮어쓰기")) return;
  try {
    prompts.v2 = (await api("PUT", "/prompts/v2", { text: $("p2").value })).text;
    $("p2").value = prompts.v2;
    refresh();
  } catch (err) { $("p2-state").textContent = errorText(err); }
};

/* 실행 */
const checked = (id) => [...document.querySelectorAll(`#${id} input:checked`)].map((i) => i.value);

function refresh() {
  const dirty = itemsDirty(), dirty2 = v2Dirty();
  $("items-state").textContent = dirty ? "저장하지 않은 변경이 있어요" : `저장된 문항 ${saved.length}개`;
  $("p2-state").textContent = !prompts.v2 && !$("p2").value.trim() ? "아직 v2가 없어요"
    : dirty2 ? "저장하지 않은 변경이 있어요" : "저장됨";
  $("p2-save").disabled = !dirty2 || !$("p2").value.trim();
  const v2Box = document.querySelector('#e-versions [value="v2"]');
  v2Box.disabled = !prompts.v2;
  document.querySelector('#e-versions [value="v3"]').disabled = !prompts.v3;
  const m = checked("e-models").length, v = checked("e-versions").length;
  const total = saved.length * m * v;
  const block = dirty ? "문항을 먼저 저장해 주세요." : v2Box.checked && dirty2 ? "v2를 먼저 저장해 주세요." : !saved.length ? "문항을 먼저 만들어 주세요." : !m ? "모델을 하나 이상 골라 주세요." : !v ? "프롬프트 버전을 하나 이상 골라 주세요." : "";
  $("s-items").textContent = dirty ? "저장 안 됨" : `${saved.length}개`;
  $("s-prompt").textContent = dirty2 ? "저장 안 됨" : Object.keys(prompts).filter((v) => prompts[v]).join(", ");
  $("s-run").textContent = running ? "실행 중" : `예상 ${total}건`;
  drawItemList();
  $("e-count").replaceChildren(`문항 ${saved.length}개 × 모델 ${m}개 × 버전 ${v}개`, el("b", { textContent: `요청 ${total}건` }));
  $("e-block").textContent = block;
  $("e-run").disabled = running || !total || !!block;
  $("items-save").disabled = running || !dirty;
  for (const id of ["set", "set-new", "set-copy", "set-rename", "set-ok"]) $(id).disabled = running;
  $("set-delete").disabled = running || sets.length < 2;
  $("set-delete").title = sets.length < 2 ? "마지막 평가셋은 삭제할 수 없어요" : "";
}

async function runBatch() {
  if (running) return;
  const models = checked("e-models"), versions = checked("e-versions"), count = saved.length;
  running = true;
  stopping = false;
  $("e-stop").hidden = false;
  $("e-run").hidden = true;
  $("e-view").hidden = true;
  refresh();
  showError();
  let done = 0, failed = 0;
  const total = count * models.length * versions.length;
  const progress = () => { Object.assign($("e-bar"), { hidden: false, max: total, value: done }); $("e-progress").textContent = `${done}/${total} 완료${failed ? `, 오류 ${failed}건` : ""}${stopping ? " (멈춤)" : ""}`; };
  progress();
  try {
    const jobs = [];
    for (const version of versions) for (const model of models) {
      const run = await api("POST", "/runs", { dataset_id: current.id, model, version, expected_count: count });
      if (!jobs.length) selected.clear(); // 이번 실행 결과부터 보여 준다. 이전 결과는 판정 단계에서 다시 고를 수 있다.
      loaded.set(run.id, run);
      selected.add(run.id);
      run.items.forEach((row) => jobs.push({ run, row }));
    }
    await loadRuns();
    async function worker() {
      for (let job; !stopping && (job = jobs.shift());) {
        job.row.status = "running";
        drawCell(job.run, job.row);
        try {
          Object.assign(job.row, await api("POST", `/runs/${job.run.id}/items/${job.row.id}`), { verdict: job.row.verdict, note: job.row.note });
        } catch (err) {
          Object.assign(job.row, { status: "error", error: errorText(err) });
        }
        done++;
        if (job.row.status !== "ok") failed++;
        drawCell(job.run, job.row);
        drawSummary();
        progress();
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    progress();
  } catch (err) { showError(err); }
  running = false;
  await loadRuns().catch(showError);
  $("e-stop").hidden = true;
  $("e-run").hidden = false;
  $("e-view").hidden = false;
  refresh();
}
$("e-run").onclick = runBatch;
$("e-view").onclick = () => go("eval", "results");
// 이미 보낸 요청은 비용이 들기 때문에 끊지 않고 결과까지 저장한다.
$("e-stop").onclick = () => { stopping = true; $("e-progress").textContent += " · 이미 보낸 요청까지 저장하고 멈출게요"; };
window.addEventListener("beforeunload", (e) => { if (running || itemsDirty() || v2Dirty()) e.preventDefault(); });

/* 판정 */
const when = (run) => new Date(run.created).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const versionName = (run) => `${run.version} #${run.prompt_hash}`;
let shown = [];   // 나란히 볼 결과. 오래된 것이 왼쪽
let groups = [];  // 문항별 { row, cells }
let at = 0;       // 지금 보는 문항
let who = 0;      // 하나씩 볼 때 지금 보는 답변(열 번호)
let side = localStorage.getItem("eval-side") === "true"; // 나란히 보기

async function loadRuns() {
  runs = (await api("GET")).runs;
  await drawRuns();
}

async function drawRuns() {
  const mine = runs.filter((r) => r.dataset_id === current.id), others = runs.filter((r) => r.dataset_id !== current.id);
  const line = (run) => {
    const box = el("input", { type: "checkbox", checked: selected.has(run.id), onchange: () => {
      box.checked ? selected.add(run.id) : selected.delete(run.id);
      drawResults();
    } });
    const label = el("label", {}, box, el("span", { className: "line" }, el("b", { textContent: `${run.model.split("/").pop()} · ${versionName(run)}` }),
      el("small", { textContent: `${run.dataset_id === current.id ? "" : `${setName(run)} · `}${when(run)} · 응답 성공 ${run.ok}/${run.total}` })));
    if (run.mock) label.append(" ", el("span", { className: "badge", textContent: "모의" }));
    const del = el("button", { type: "button", className: "iconbtn", disabled: running, onclick: () => removeRun(run) }, icon("trash", "s"));
    del.setAttribute("aria-label", `${when(run)} ${run.model} ${run.version} 결과 삭제`);
    return el("li", {}, label, del);
  };
  $("runs").replaceChildren(...mine.map(line));
  if (!mine.length) $("runs").append(el("li", { className: "muted", textContent: "이 평가셋으로 실행한 결과가 아직 없어요." }));
  $("other-runs").replaceChildren(...others.map(line));
  $("others-title").textContent = `다른 평가셋의 결과 (${others.length}개)`;
  $("others").hidden = !others.length;
  await drawResults();
}

async function removeRun(run) {
  if (running || !await confirmed("이 결과를 삭제할까요? 되돌릴 수 없어요.", "삭제하기")) return;
  try {
    await api("DELETE", `/runs/${run.id}`);
    selected.delete(run.id);
    await loadRuns();
  } catch (err) { $("runs-dialog").close(); showError(err); }
}

const seconds = (ms) => (ms == null ? UNKNOWN : `${(ms / 1000).toFixed(2)}초`);
const number = (n) => (n == null ? UNKNOWN : n.toLocaleString("ko-KR"));
const money = (n) => (n == null ? UNKNOWN : n === 0 ? "$0" : `$${n < 1e-6 ? n.toPrecision(2) : n.toFixed(6)}`);
const STATUS = { ok: "성공", error: "실패", pending: "실행 안 함" };
const answered = (row) => row.status === "ok" || row.status === "error";

function answerContent(run, row) {
  const status = row.status === "running" ? (running ? "진행 중" : `${UNKNOWN} (실행 중 중단됨)`) : STATUS[row.status];
  const facts = [["응답", status], ["시간", seconds(row.latency_ms)], ["비용", money(row.cost)],
    ["입력 토큰", number(row.input_tokens)], ["출력 토큰", number(row.output_tokens)]];
  const answer = el("div", { className: "answer" });
  if (row.status === "ok") answer.append(markdown(row.answer));
  if (row.error) answer.append(el("p", { className: "error", textContent: row.error }));
  return [el("h3", {}, modelName(run.model), el("span", { className: "badge", textContent: versionName(run) + (run.mock ? " · 모의" : "") })), answer,
    el("dl", { className: "facts" }, ...facts.map(([k, v]) => el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v }))))];
}

let saving = Promise.resolve(); // 메모와 판정이 누른 순서대로 저장되게 한다

function judgeForm(run, row, onJudged) {
  const state = el("span", { className: "muted", role: "status" });
  const note = el("textarea", { rows: 1, maxLength: 5000, value: row.note, placeholder: "메모 (선택)" });
  note.setAttribute("aria-label", "판정 메모");
  const buttons = [["pass", "통과"], ["fail", "실패"]].map(([value, textContent]) => {
    const b = el("button", { type: "button", textContent, className: value, onclick: async () => {
      const verdict = row.verdict === value ? "" : value;
      if (await keep(verdict) && verdict) onJudged?.();
    } });
    b.dataset.value = value;
    return b;
  });
  const paint = () => buttons.forEach((b) => b.setAttribute("aria-pressed", b.dataset.value === row.verdict));
  async function keep(verdict) {
    const before = { verdict: row.verdict, note: row.note };
    Object.assign(row, { verdict, note: note.value });
    paint();
    let ok = true;
    try {
      const body = { verdict, note: row.note };
      await (saving = saving.catch(() => {}).then(() => api("PATCH", `/runs/${run.id}/items/${row.id}`, body)));
      state.textContent = "저장됨";
    } catch (err) {
      ok = false;
      Object.assign(row, before);
      paint();
      state.textContent = errorText(err);
    }
    drawProgress();
    drawSummary();
    return ok;
  }
  note.onchange = () => keep(row.verdict);
  paint();
  return el("div", { className: "judge" }, el("div", { className: "verdict" }, ...buttons), note, state);
}

const cellId = (run, row) => `cell-${run.id}-${row.id}`;
function drawCell(run, row) {
  // 지금 화면에 보이는 답변만 다시 그린다. 쓰고 있는 메모가 지워지지 않게 한다.
  const cell = document.getElementById(cellId(run, row));
  if (cell && side) cell.replaceChildren(...answerContent(run, row), ...(answered(row) ? [judgeForm(run, row)] : []));
  else if (cell) drawQuestion();
  drawProgress();
}

function total(run, key, format) {
  const known = run.items.map((r) => r[key]).filter((v) => v != null);
  const missing = run.items.length - known.length;
  if (!known.length) return UNKNOWN;
  return format(known.reduce((a, b) => a + b, 0)) + (missing ? ` (${missing}건 ${UNKNOWN})` : "");
}

function drawSummary() {
  const count = (run, v) => run.items.filter((r) => r.verdict === v).length;
  $("e-scores").replaceChildren(...shown.map((run) => {
    const pass = count(run, "pass"), fail = count(run, "fail"), all = run.items.length;
    const bar = el("div", { className: "scorebar" }, el("i", { className: "pass" }), el("i", { className: "fail" }));
    bar.children[0].style.width = `${pass / all * 100}%`;
    bar.children[1].style.width = `${fail / all * 100}%`;
    return el("article", { className: "score" },
      el("header", {}, modelName(run.model), el("span", { className: "badge", textContent: versionName(run) + (run.mock ? " · 모의" : "") })),
      el("p", {}, el("strong", { textContent: pass }), ` / ${all}개 통과`), bar,
      el("p", { className: "muted", textContent: `실패 ${fail} · 미판정 ${count(run, "")}` }),
      el("dl", {}, ...[["시간 합", total(run, "latency_ms", seconds)], ["비용 합", total(run, "cost", money)]].map(([k, v]) =>
        el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v })))));
  }));
  const head = ["평가셋", "모델", "버전", "실행", "통과", "실패", "미판정", "응답 성공", "시간 합", "비용 합", "입력 토큰", "출력 토큰"];
  $("e-summary").replaceChildren(el("div", { className: "scroll" }, el("table", {},
    el("thead", {}, el("tr", {}, ...head.map((h) => el("th", { textContent: h, scope: "col" })))),
    el("tbody", {}, ...shown.map((run) => el("tr", {}, ...[setName(run), run.model, versionName(run), when(run) + (run.mock ? " (모의)" : ""),
      count(run, "pass"), count(run, "fail"), count(run, ""), `${run.items.filter((r) => r.status === "ok").length}/${run.items.length}`,
      total(run, "latency_ms", seconds), total(run, "cost", money), total(run, "input_tokens", number), total(run, "output_tokens", number),
    ].map((v) => el("td", { textContent: v }))))))),
  ...shown.map((run) => el("details", {}, el("summary", { textContent: `${run.model} ${versionName(run)} 실행 당시 프롬프트` }),
    el("pre", { className: "prompt", textContent: run.prompt }))));
}

const MARK = { pass: "통과", fail: "실패" };

function drawProgress() {
  const all = groups.flatMap((g) => g.cells).filter((c) => c && answered(c));
  const done = all.filter((c) => c.verdict).length;
  $("s-results").textContent = all.length ? `판정 ${done}/${all.length}` : `결과 ${runs.filter((r) => r.dataset_id === current.id).length}개`;
  document.querySelectorAll("#jump button").forEach((b, i) => {
    const cells = groups[i].cells.filter((c) => c && answered(c));
    const judged = cells.filter((c) => c.verdict).length;
    b.classList.toggle("done", cells.length > 0 && judged === cells.length);
    b.title = `${groups[i].row.question.replace(/\s+/g, " ").slice(0, 60)} (판정 ${judged}/${cells.length})`;
    b.setAttribute("aria-label", `문항 ${i + 1}, 판정 ${judged}/${cells.length}`);
  });
  document.querySelectorAll("#who button").forEach((b, i) => {
    const cell = groups[at].cells[i];
    b.dataset.verdict = cell?.verdict || "";
    b.querySelector("span").textContent = !cell ? "문항 없음" : MARK[cell.verdict] || (answered(cell) ? "미판정" : "답변 없음");
  });
}

function show(question, column) {
  at = question;
  who = column;
  drawQuestion();
  $("e-results").scrollIntoView({ block: "start" });
}

// 하나씩 볼 때는 답변 단위로, 나란히 볼 때는 문항 단위로 움직인다.
function neighbor(dir) {
  if (side) return groups[at + dir] ? [at + dir, who] : null;
  const n = at * shown.length + who + dir;
  return n >= 0 && n < groups.length * shown.length ? [Math.floor(n / shown.length), n % shown.length] : null;
}

function drawQuestion() {
  if (!groups.length) {
    return $("e-results").replaceChildren(el("div", { className: "blank" }, el("h3", { textContent: runs.some((r) => r.dataset_id === current.id) ? "비교할 결과를 골라 주세요" : "아직 실행한 결과가 없어요" }),
      el("p", { textContent: runs.some((r) => r.dataset_id === current.id) ? "위쪽의 ‘비교할 결과’에서 볼 결과를 고를 수 있어요." : "실행 단계에서 모델을 골라 실행하면 여기에서 답변을 비교하고 판정할 수 있어요." })));
  }
  who = Math.min(who, shown.length - 1);
  const { row, cells } = groups[at];
  const turn = (text, dir) => {
    const to = neighbor(dir);
    return el("button", { type: "button", textContent: text, disabled: !to, onclick: () => show(...to) });
  };
  const unit = side ? "문항" : "답변";
  const jump = el("div", { id: "jump", role: "group", ariaLabel: "문항 이동" }, ...groups.map((_, i) => {
    const b = el("button", { type: "button", textContent: i + 1, onclick: () => show(i, 0) });
    if (i === at) b.setAttribute("aria-current", "true");
    return b;
  }));
  const mode = el("div", { className: "seg", role: "group", ariaLabel: "보기 방식" }, ...[["하나씩", false], ["나란히", true]].map(([text, value]) => {
    const b = el("button", { type: "button", textContent: text, onclick: () => {
      side = value;
      localStorage.setItem("eval-side", side);
      drawQuestion();
    } });
    if (side === value) b.setAttribute("aria-current", "true");
    return b;
  }));
  const question = el("h2", { className: "question-text", textContent: row.question });
  const criteria = el("div", { className: "criteria" },
    el("div", {}, el("strong", { textContent: "기대 행동" }), el("p", { textContent: row.expected || "적지 않았어요" })),
    el("div", {}, el("strong", { textContent: "실패 기준" }), el("p", { textContent: row.failure || "적지 않았어요" })));
  const missing = (run) => [el("h3", {}, modelName(run.model), el("span", { className: "badge", textContent: versionName(run) })),
    el("p", { className: "muted", textContent: "이 실행에는 같은 내용의 문항이 없어요." })];
  const bar = el("div", { className: "pagebar" }, jump, mode);

  if (side) {
    $("e-results").replaceChildren(bar, el("div", { className: "panel brief" }, question, criteria),
      el("div", { className: "cells" }, ...cells.map((cell, i) => cell
        ? el("article", { className: "cell", id: cellId(shown[i], cell) }, ...answerContent(shown[i], cell), ...(answered(cell) ? [judgeForm(shown[i], cell)] : []))
        : el("article", { className: "cell" }, ...missing(shown[i])))),
      el("div", { className: "actions" }, turn(`이전 ${unit}`, -1), turn(`다음 ${unit}`, 1)));
  } else {
    const run = shown[who], cell = cells[who];
    const sameModel = new Set(shown.map((r) => r.model)).size < shown.length;
    const tabs = el("div", { id: "who" }, ...shown.map((r, i) => {
      const b = el("button", { type: "button", title: `${r.model} ${versionName(r)}`, onclick: () => show(at, i) },
        el("b", { textContent: r.model.split("/").pop() + (sameModel ? ` · ${versionName(r)}` : "") }), el("span"));
      if (i === who) b.setAttribute("aria-current", "true");
      return b;
    }));
    const next = neighbor(1);
    const judge = cell && answered(cell) ? judgeForm(run, cell, () => {
      // 저장을 기다리는 동안 다른 답변으로 옮겼다면 그대로 둔다.
      if (next && groups[at].cells[who] === cell) show(...next);
    }) : el("p", { className: "muted", textContent: "판정할 답변이 없어요." });
    $("e-results").replaceChildren(bar, el("div", { className: "one" },
      el("aside", { className: "panel brief" }, question, criteria),
      el("div", { className: "panel" }, tabs, el("article", { className: "reading", id: cell ? cellId(run, cell) : "" }, ...(cell ? answerContent(run, cell) : missing(run))),
        el("footer", { className: "judgebar" }, judge, el("div", { className: "actions" }, turn("이전", -1), turn("다음", 1))))));
  }
  drawProgress();
}

let drawing = 0;
async function drawResults() {
  const turn = ++drawing;
  try {
    await Promise.all([...selected].filter((id) => !loaded.has(id)).map(async (id) => loaded.set(id, await api("GET", `/runs/${id}`))));
  } catch (err) { return showError(err); }
  if (turn !== drawing) return; // 그사이 선택이 바뀌었으면 최신 것만 그린다
  localStorage.setItem(`eval-selected:${current.id}`, JSON.stringify([...selected]));
  shown = runs.filter((r) => selected.has(r.id)).reverse().map((r) => loaded.get(r.id));
  // 같은 문항이라도 질문이나 기준을 고쳤다면 다른 문항으로 나눠, 다른 조건끼리 비교되지 않게 한다.
  const key = (r) => JSON.stringify([r.id, r.question, r.expected, r.failure]);
  const found = new Map();
  shown.forEach((run, i) => run.items.forEach((row) => {
    if (!found.has(key(row))) found.set(key(row), { row, cells: shown.map(() => null) });
    found.get(key(row)).cells[i] = row;
  }));
  groups = [...found.values()];
  at = Math.min(at, Math.max(0, groups.length - 1));
  $("runs-title").textContent = `비교할 결과 ${shown.length}개`;
  $("sum-box").hidden = !shown.length;
  drawSummary();
  drawQuestion();
  drawProgress();
}

// 평가셋을 열면 지난번에 고른 결과를, 없으면 가장 최근에 함께 실행한 결과를 보여 준다.
function pickRuns() {
  selected.clear();
  let ids = [];
  try { ids = JSON.parse(localStorage.getItem(`eval-selected:${current.id}`)) || []; } catch { /* 손상된 값은 무시 */ }
  const known = runs.filter((r) => ids.includes(r.id));
  const mine = runs.filter((r) => r.dataset_id === current.id);
  const latest = mine.filter((r) => r.total === mine[0].total && new Date(mine[0].created) - new Date(r.created) < 5000);
  (known.length ? known : latest).forEach((r) => selected.add(r.id));
}

/* 창과 메뉴 */
$("set-more").onclick = () => {
  const menu = $("set-menu"), box = $("set-more").getBoundingClientRect();
  menu.showPopover();
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${box.bottom + 4}px`;
};
$("set-menu").addEventListener("click", () => $("set-menu").hidePopover());
$("paste-open").onclick = () => { $("paste-state").textContent = ""; $("paste-dialog").showModal(); };
$("runs-title").onclick = () => $("runs-dialog").showModal();
for (const dialog of document.querySelectorAll("dialog")) {
  for (const b of dialog.querySelectorAll("[data-close]")) b.onclick = () => dialog.close("");
  dialog.onclick = (e) => { if (e.target === dialog) dialog.close(""); };
}
// 왼쪽은 읽기 전용 참고 프롬프트, 오른쪽은 고칠 수 있는 v2
const REFS = ["p1", "p3", "guide"];
function showRef(id) {
  for (const name of REFS) $(name).hidden = name !== id;
  mark(document.querySelectorAll("[data-ref]"), "ref", id);
}
for (const b of document.querySelectorAll("[data-ref]")) b.onclick = () => showRef(b.dataset.ref);
showRef("p1");
for (const node of document.querySelectorAll("[data-icon]")) node.append(icon(node.dataset.icon, "s"));

/* 시작 */
try {
  const [config, data] = await Promise.all([getConfig(), api("GET")]);
  ({ datasets: sets, prompts, runs } = data);
  $("e-models").append(...config.models.map((m, i) =>
    el("label", {}, el("input", { type: "checkbox", value: m, checked: i === 0, onchange: refresh }), modelName(m))));
  $("e-versions").onchange = refresh;
  $("p1").textContent = prompts.v1;
  $("p3").textContent = prompts.v3 || "아직 v3가 없어요.";
  $("guide").textContent = data.guide;
  $("p2").value = prompts.v2 || "";
  await openSet(localStorage.getItem("eval-set"));
  // 저장된 결과가 있으면 결과부터 보여 준다.
  if (!stepChosen && shown.length) go($("tab-eval").hidden ? "quick" : "eval", "results");
} catch (err) {
  showError(err);
  $("e-run").disabled = $("items-save").disabled = $("p2-save").disabled = true;
  for (const id of ["set", "set-new", "set-copy", "set-rename", "set-delete"]) $(id).disabled = true;
}
