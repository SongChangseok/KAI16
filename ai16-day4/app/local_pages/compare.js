import { el, errorText, getConfig, icon, markdown, modelName, post } from "/static/common.js";

const $ = (id) => document.getElementById(id);
const PARALLEL = 4;
let controller = null;

const questions = () => [...document.querySelectorAll("#questions textarea")].map((t) => t.value.trim()).filter(Boolean);
const version = () => document.querySelector("#version input:checked").value;
const models = () => [...document.querySelectorAll("#models input:checked")].map((i) => i.value);

function refresh() {
  const q = questions().length, m = models().length;
  $("count").textContent = q * m ? `질문 ${q}개 × 모델 ${m}개 = 요청 ${q * m}건` : q ? "모델을 하나 이상 골라 주세요" : "질문을 적어 주세요";
  $("run").disabled = !!controller || q * m === 0;
  const rows = [...document.querySelectorAll(".question")];
  rows.forEach((row, i) => {
    row.querySelector("textarea").setAttribute("aria-label", `질문 ${i + 1}`);
    const del = row.querySelector("button");
    del.setAttribute("aria-label", `질문 ${i + 1} 삭제`);
    del.hidden = rows.length === 1;
  });
}

function addQuestion(text = "") {
  const input = el("textarea", { rows: 3, maxLength: 20000, value: text, placeholder: "비교할 질문을 적어 주세요", oninput: refresh });
  const row = el("div", { className: "question" }, input);
  row.append(el("button", { type: "button", className: "iconbtn", onclick: () => { row.remove(); refresh(); } }, icon("trash", "s")));
  $("questions").append(row);
  refresh();
  return input;
}

async function run() {
  if (controller) return;
  // 실행 시점의 질문과 모델을 고정한다. 이후 입력을 바꿔도 이번 실행에는 영향이 없다.
  const qs = questions(), ms = models(), picked = version();
  const jobs = [];
  $("results").replaceChildren(...qs.map((question, i) => {
    const cells = ms.map((model) => {
      const body = el("div", {}, el("p", { className: "muted", textContent: "대기 중" }));
      jobs.push({ question, model, body });
      return el("article", { className: "cell" }, el("h3", {}, modelName(model), el("span", { className: "badge", textContent: picked })), body);
    });
    return el("section", { className: "result" },
      el("h2", {}, el("span", { className: "no", textContent: i + 1 }), el("span", { textContent: question })), el("div", { className: "cells" }, ...cells));
  }));
  if (!jobs.length) return;

  controller = new AbortController();
  const { signal } = controller;
  const total = jobs.length;
  let done = 0, failed = 0;
  const progress = () => {
    Object.assign($("bar"), { hidden: false, max: total, value: done });
    $("progress").textContent = `${done}/${total} 완료${failed ? `, 오류 ${failed}건` : ""}`; };
  $("stop").hidden = false;
  $("run").hidden = true;
  refresh();
  progress();

  async function worker() {
    for (let job; (job = jobs.shift());) {
      const show = (className, text, busy) => job.body.replaceChildren(el("p", { className }, ...(busy ? [el("span", { className: "loader" })] : []), text));
      if (signal.aborted) { show("muted", "보내기 전에 멈췄어요"); continue; }
      show("waiting", "답변을 기다리고 있어요", true);
      try {
        const res = await post("/api/local/compare", { question: job.question, model: job.model, version: picked }, signal);
        job.body.replaceChildren(markdown((await res.json()).text));
      } catch (err) {
        if (err.name === "AbortError") { show("muted", "멈췄어요"); continue; }
        failed++;
        show("error", errorText(err));
      }
      done++;
      progress();
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (signal.aborted) $("progress").textContent += " (멈춤)";
  controller = null;
  $("stop").hidden = true;
  $("run").hidden = false;
  refresh();
}

$("add").onclick = () => addQuestion().focus();
$("run").onclick = () => {
  run();
  if (matchMedia("(max-width: 1023px)").matches) $("results").scrollIntoView(); // 좁은 화면에서는 결과가 설정 아래에 있다
};
$("stop").onclick = () => controller?.abort();
$("run").disabled = true;

try {
  const config = await getConfig();
  $("mock").hidden = !config.mock;
  const now = document.querySelector(`#version [value="${config.prompt_version}"]`);
  now.checked = true;
  $("prompt").textContent = `대화 화면에서 쓰는 버전은 ${config.prompt_version}이에요. 공통 가이드는 늘 뒤에 붙어요.`;
  $("models").append(...config.models.map((m) =>
    el("label", {}, el("input", { type: "checkbox", value: m, checked: true, onchange: refresh }), modelName(m))));
  addQuestion("챗봇 화면을 좀 더 쓰기 편하게 바꾸고 싶어");
} catch (err) {
  $("progress").textContent = errorText(err);
}
