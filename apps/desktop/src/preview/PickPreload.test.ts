import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";

const ipc = vi.hoisted(() => ({
  listeners: new Map<string, (...args: unknown[]) => void>(),
  send: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) =>
      ipc.listeners.set(channel, listener),
    off: () => {},
    send: ipc.send,
  },
}));
vi.mock("react-grab/primitives", () => ({ getElementContext: vi.fn() }));

let annotationRoot: ShadowRoot;
const pageListeners: Array<() => void> = [];

beforeAll(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};
  HTMLElement.prototype.hidePopover ??= () => {};
  const attachShadow = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
    annotationRoot = attachShadow.call(this, init);
    return annotationRoot;
  });
  await import("./PickPreload.ts");
});

afterEach(() => {
  ipc.listeners.get(CANCEL_PICK_CHANNEL)?.({});
  for (const remove of pageListeners.splice(0)) remove();
  ipc.send.mockClear();
});

// Mimics a page that traps keys or the clipboard in the capture phase.
function pageTraps(type: string) {
  const listener = vi.fn((event: Event) => event.preventDefault());
  window.addEventListener(type, listener, true);
  pageListeners.push(() => window.removeEventListener(type, listener, true));
  return listener;
}

function startAnnotation() {
  ipc.listeners.get(START_PICK_CHANNEL)?.({}, undefined, true);
  const comment = annotationRoot.querySelector("textarea");
  if (!comment) throw new Error("Missing annotation comment field");
  comment.focus();
  return comment;
}

const editingEvent = (type: string, init: KeyboardEventInit = {}) =>
  type.startsWith("key")
    ? new KeyboardEvent(type, {
        key: "a",
        ...init,
        bubbles: true,
        composed: true,
        cancelable: true,
      })
    : new Event(type, { bubbles: true, composed: true, cancelable: true });

describe("annotation fields on a page that traps editing events", () => {
  it.each(["keydown", "keypress", "copy", "cut", "paste", "beforeinput"])(
    "keeps native %s working in the comment",
    (type) => {
      const page = pageTraps(type);
      const event = editingEvent(type);
      startAnnotation().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(page).not.toHaveBeenCalled();
    },
  );

  it("still closes the annotation on Escape from the comment", () => {
    startAnnotation().dispatchEvent(editingEvent("keydown", { key: "Escape" }));
    expect(ipc.send).toHaveBeenCalledWith(ELEMENT_PICKED_CHANNEL, null);
  });

  it("keeps the annotation when Escape dismisses an IME candidate", () => {
    const comment = startAnnotation();
    comment.value = "draft";
    comment.dispatchEvent(editingEvent("keydown", { key: "Escape", isComposing: true }));
    expect(annotationRoot.host.isConnected).toBe(true);
    expect(comment.value).toBe("draft");
    expect(ipc.send).not.toHaveBeenCalledWith(ELEMENT_PICKED_CHANNEL, null);
  });

  it("leaves the page's own fields alone", () => {
    const page = pageTraps("paste");
    startAnnotation();
    const input = document.body.appendChild(document.createElement("textarea"));
    const event = editingEvent("paste");
    input.dispatchEvent(event);
    input.remove();
    expect(event.defaultPrevented).toBe(true);
    expect(page).toHaveBeenCalledOnce();
  });
});

describe("annotation tool keys", () => {
  const toolAttribute = () => document.documentElement.getAttribute("data-t3code-annotation-tool");

  it("switches tools from the keyboard after a toolbar button is clicked", () => {
    startAnnotation();
    const region = Array.from(annotationRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Region",
    );
    if (!region) throw new Error("Region toolbar button not found");

    region.focus();
    region.click();
    expect(toolAttribute()).toBe("marquee");

    region.dispatchEvent(editingEvent("keydown", { key: "v" }));
    expect(toolAttribute(), "V should switch to Select while focus is on a toolbar button").toBe(
      "select",
    );
  });

  it("keeps the tool while typing a tool key in the comment", () => {
    startAnnotation().dispatchEvent(editingEvent("keydown", { key: "r" }));
    expect(toolAttribute()).toBe("select");
  });
});

it.each([
  { scrolled: false, rect: { x: 40, y: 60, width: 200, height: 120 } },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 } },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect }) => {
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    using _rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockImplementation(() => (card.isConnected ? pickedRect : new DOMRect()));
    document.elementsFromPoint = () => [card];
    using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
    startAnnotation();
    const pickedCalls = () =>
      ipc.send.mock.calls.filter(([channel]) => channel === ELEMENT_PICKED_CHANNEL);

    card.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(annotationRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();
    expect(attach.disabled).toBe(false);
    expect(pickedCalls()).toHaveLength(0);
    const listenerIndex = listeners.mock.contexts.findIndex(
      (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
    );
    const listener = listeners.mock.calls[listenerIndex]?.[1];
    if (typeof listener !== "function") throw new Error("Attach click listener not found");
    // The DOM test environment has no native input source.
    listener.call(attach, { isTrusted: true } as MouseEvent);

    await vi.waitFor(() => expect(pickedCalls()).not.toHaveLength(0));
    const [, annotation] = pickedCalls()[0] ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
  },
);
