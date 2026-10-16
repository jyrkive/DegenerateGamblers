// Small DOM helpers for the page. Text always goes in as text, never as HTML, so a model's words cannot inject markup.

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined && className !== "") {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

// The element with this id. The page's markup is fixed, so a missing id is a build error and fails loudly.
export function htmlElement(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLElement)) {
    throw new Error(`viewer page is missing #${id}`);
  }
  return node;
}

export function imageElement(id: string): HTMLImageElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLImageElement)) {
    throw new Error(`viewer page is missing the image #${id}`);
  }
  return node;
}
