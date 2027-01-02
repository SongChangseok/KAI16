import { el, errorText, getConfig, markdown, post } from "/static/common.js";

const $ = (id) => document.getElementById(id);
const PARALLEL = 4;
let controller = null;

const questions = () => [...document.querySelectorAll("#questions textarea")].map((t) => t.value.trim()).filter(Boolean);
const models = () => [...document.querySelectorAll("#models input:checked")].map((i) => i.value);

function refresh() {
  const q = questions().length, m = models().length;
  $("count").textContent = `질문 ${q}개 × 모델 ${m}개 = 요청 ${q * m}건`;
  $("run").disabled = !!controller || q * m === 0;
  const rows = [...document.querySelectorAll(".question")];
  rows.forEach((row, i) => {
    row.querySelector("textarea").setAttribute("aria-label", `질문 ${i + 1}`);
    const del = row.querySelector("button");
    del.setAttribute("aria-label", `질문 ${i + 1} 삭제`);
    del.disabled = rows.length === 1;
  });
}

function addQuestion(text = "") {
  const input = el("textarea", { rows: 2, maxLength: 20000, value: text, placeholder: "비교할 질문", oninput: refresh });
  const row = el("div", { className: "question" }, input);
  row.append(el("button", { type: "button", textContent: "삭제", onclick: () => { row.remove(); refresh(); } }));
  $("questions").append(row);
  refresh();
  return input;
}

async function run() {
  if (controller) return;
  // 실행 시점의 질문과 모델을 고정한다. 이후 입력을 바꿔도 이번 실행에는 영향이 없다.
  const qs = questions(), ms = models();
  const jobs = [];
  $("results").replaceChildren(...qs.map((question, i) => {
    const cells = ms.map((model) => {
      const body = el("div", {}, el("p", { className: "muted", textContent: "대기 중" }));
      jobs.push({ question, model, body });
      return el("article", { className: "cell" }, el("h3", { textContent: model }), body);
    });
    return el("section", { className: "result" },
      el("h2", { textContent: `${i + 1}. ${question}` }), el("div", { className: "cells" }, ...cells));
  }));
  if (!jobs.length) return;

  controller = new AbortController();
  const { signal } = controller;
  const total = jobs.length;
  let done = 0, failed = 0;
  const progress = () => { $("progress").textContent = `${done}/${total} 완료${failed ? `, 오류 ${failed}건` : ""}`; };
  $("stop").hidden = false;
  refresh();
  progress();

  async function worker() {
    for (let job; (job = jobs.shift());) {
      const show = (className, text) => job.body.replaceChildren(el("p", { className, textContent: text }));
      if (signal.aborted) { show("muted", "중지됨 (요청하지 않음)"); continue; }
      show("muted", "답변을 기다리고 있습니다…");
      try {
        const res = await post("/api/local/compare", { question: job.question, model: job.model }, signal);
        job.body.replaceChildren(markdown((await res.json()).text));
      } catch (err) {
        if (err.name === "AbortError") { show("muted", "중지됨"); continue; }
        failed++;
        show("error", errorText(err));
      }
      done++;
      progress();
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (signal.aborted) $("progress").textContent += " (중지됨)";
  controller = null;
  $("stop").hidden = true;
  refresh();
}

$("add").onclick = () => addQuestion().focus();
$("run").onclick = run;
$("stop").onclick = () => controller?.abort();
$("run").disabled = true;

try {
  const config = await getConfig();
  $("mock").hidden = !config.mock;
  $("prompt").textContent = `시스템 프롬프트 ${config.prompt_version}`;
  $("models").append(...config.models.map((m) =>
    el("label", {}, el("input", { type: "checkbox", value: m, checked: true, onchange: refresh }), ` ${m}`)));
  addQuestion("챗봇 화면을 좀 더 쓰기 편하게 바꾸고 싶어");
} catch (err) {
  $("progress").textContent = errorText(err);
}
