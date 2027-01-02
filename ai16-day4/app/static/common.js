export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// 모델 출력은 innerHTML 없이 텍스트 노드로만 넣는다.
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((part) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return el("strong", { textContent: part.slice(2, -2) });
    if (/^`[^`]+`$/.test(part)) return el("code", { textContent: part.slice(1, -1) });
    return document.createTextNode(part);
  });
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "복사됨";
  } catch {
    button.textContent = "복사 실패";
  }
  setTimeout(() => { button.textContent = "복사"; }, 1500);
}

function codeBlock(text) {
  const button = el("button", { type: "button", textContent: "복사" });
  button.onclick = () => copy(text, button);
  return el("div", { className: "code" },
    el("header", {}, el("span", { className: "muted", textContent: "요청문" }), button),
    el("pre", { textContent: text }));
}

export function markdown(source) {
  const root = el("div", { className: "md" });
  const lines = source.split("\n");
  let list = null, para = null;
  const close = () => { list = para = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      close();
      // 여는 표시와 같은 문자로 같거나 더 길게 닫힐 때까지가 한 블록이다.
      const end = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      const body = [];
      while (++i < lines.length && !end.test(lines[i])) body.push(lines[i]);
      root.append(codeBlock(body.join("\n")));
      continue;
    }
    if (!line.trim()) { para = null; continue; }
    const heading = line.match(/^#{1,6}\s+(.*)/);
    if (heading) { close(); root.append(el("h3", {}, ...inline(heading[1]))); continue; }
    const item = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)/);
    if (item) {
      const tag = item[1] ? "OL" : "UL";
      if (list?.tagName !== tag) {
        list = el(tag.toLowerCase());
        if (item[1]) list.start = Number(item[1]);
        root.append(list);
      }
      para = null;
      list.append(el("li", {}, ...inline(item[2])));
      continue;
    }
    list = null;
    if (para) para.append(el("br"), ...inline(line));
    else root.append(para = el("p", {}, ...inline(line)));
  }
  return root;
}

export async function post(url, body, signal) {
  const res = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || "요청을 처리하지 못했습니다.");
  }
  return res;
}

export const errorText = (err) =>
  err instanceof TypeError ? "서버에 연결하지 못했습니다." : err.message;

export async function getConfig() {
  const res = await fetch("/api/config");
  if (!res.ok) throw new Error("설정을 불러오지 못했습니다.");
  return res.json();
}
