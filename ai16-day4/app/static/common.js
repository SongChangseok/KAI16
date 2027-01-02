export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// 아이콘: Lucide(ISC). 24px 그리드, 1.5px 선.
const circle = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const ICONS = {
  menu: "M4 6h16M4 12h16M4 18h16",
  x: "M18 6 6 18M6 6l12 12",
  plus: "M5 12h14M12 5v14",
  check: "M20 6 9 17l-5-5",
  right: "m9 18 6-6-6-6",
  chevron: "m6 9 6 6 6-6",
  left: "M19 12H5M12 19l-7-7 7-7",
  doc: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7zM14 2v4a2 2 0 0 0 2 2h4M16 13H8M16 17H8M10 9H8",
  down: "M12 5v14M19 12l-7 7-7-7",
  compose: "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z",
  pencil: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4",
  trash: "M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
  copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  columns: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM12 3v18",
  search: `${circle(11, 11, 8)}M21 21l-4.3-4.3`,
  globe: `${circle(12, 12, 10)}M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20`,
  alert: `${circle(12, 12, 10)}M12 8v4M12 16h.01`,
  more: [5, 12, 19].map((x) => circle(x, 12, 1)).join(""),
};
export function icon(name, size = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `icon ${size}`);
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

// 모델 출력은 innerHTML 없이 텍스트 노드로만 넣는다. 링크는 http(s)만 연다.
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/;
function inline(text) {
  return text.split(INLINE).filter(Boolean).map((part) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return el("strong", { textContent: part.slice(2, -2) });
    if (/^`[^`]+`$/.test(part)) return el("code", { textContent: part.slice(1, -1) });
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (link) return el("a", { href: link[2], title: link[2], textContent: link[1], target: "_blank", rel: "noopener noreferrer" });
    return document.createTextNode(part);
  });
}

export function copyButton(text, label, size = "s") {
  const button = el("button", { type: "button", className: "copy" });
  const show = (name, message) => button.replaceChildren(icon(name, size), el("span", { role: "status", textContent: message }));
  let timer;
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      show("check", "복사했어요");
    } catch {
      show("alert", "복사하지 못했어요");
    }
    clearTimeout(timer);
    timer = setTimeout(() => show("copy", label), 2000);
  };
  show("copy", label);
  return button;
}

// 언어 표시가 없거나 글이면 요청문, 그 밖에는 코드로 보여 준다. 아직 쓰는 중이면 복사를 막는다.
export const isCode = (lang) => Boolean(lang) && !/^(text|txt|plaintext|plain|md|markdown)$/i.test(lang);
export function codeBlock(text, lang, writing) {
  const code = isCode(lang);
  const name = code ? "코드" : "요청문";
  return el("div", { className: `request${code ? " code" : ""}` },
    el("header", {}, el("strong", { textContent: name }),
      writing ? el("span", { className: "muted", textContent: "쓰고 있어요" }) : copyButton(text, `${name} 복사하기`)),
    el("pre", { textContent: text }));
}

// block: 코드 블록을 그리는 함수. 대화 화면은 요청문을 따로 모아 보여 주려고 바꿔 쓴다.
export function markdown(source, live = false, block = codeBlock) {
  const root = el("div", { className: "md" });
  const lines = source.split("\n");
  let list = null, para = null;
  const close = () => { list = para = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*(\S*)/);
    if (fence) {
      close();
      // 여는 표시와 같은 문자로 같거나 더 길게 닫힐 때까지가 한 블록이다.
      const end = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      const body = [];
      while (++i < lines.length && !end.test(lines[i])) body.push(lines[i]);
      root.append(block(body.join("\n"), fence[2], live && i >= lines.length));
      continue;
    }
    if (!line.trim()) { para = null; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { close(); root.append(el("hr")); continue; }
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

// "제공사/모델"에서 모델 이름을 앞세워 보여 준다.
export function modelName(model) {
  const [provider, name] = model.split("/");
  return el("span", { className: "model", title: model }, el("b", { textContent: name || provider }), el("small", { textContent: name ? provider : "" }));
}

export async function post(url, body, signal) {
  const res = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || "요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
  }
  return res;
}

export const errorText = (err) =>
  err instanceof TypeError ? "서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요." : err.message;

export async function getConfig() {
  const res = await fetch("/api/config");
  if (!res.ok) throw new Error("화면을 준비하지 못했어요. 새로고침해 주세요.");
  return res.json();
}
