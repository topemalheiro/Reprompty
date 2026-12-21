import { describe, expect, it } from "vitest";
import {
  buildWindowAgentState,
  findWindowAgentState,
  getViewSwitcherProbeScript,
  groupTargetsByPage,
  isAuxiliaryEditorPage,
  mapAgentLabelToKind,
  mapTargetUrlToAgent,
  type CdpTarget,
  type ViewSwitcherProbe,
  type WindowAgentState,
} from "../src/core/cdp-client.ts";
import { resolveBackgroundRoute as resolveWindowsRoute } from "../src/platform/windows.ts";
import { resolveBackgroundRoute as resolveLinuxRoute } from "../src/platform/linux.ts";

interface MockRect {
  width: number;
  height: number;
}

interface MockNodeInit {
  tag?: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  text?: string;
  rect?: MockRect;
  style?: { visibility?: string; display?: string };
  children?: MockElement[];
}

class MockElement {
  tagName: string;
  id: string;
  classes: Set<string>;
  attrs: Map<string, string>;
  textContent: string;
  rect: MockRect;
  style: { visibility: string; display: string };
  children: MockElement[];
  parentElement: MockElement | null = null;
  classList: { contains: (cls: string) => boolean };

  constructor(init: MockNodeInit = {}) {
    this.tagName = (init.tag ?? "DIV").toUpperCase();
    this.id = init.id ?? "";
    this.classes = new Set(init.classes ?? []);
    this.attrs = new Map(Object.entries(init.attrs ?? {}));
    if (this.id) this.attrs.set("id", this.id);
    this.textContent = init.text ?? "";
    this.rect = init.rect ?? { width: 100, height: 35 };
    this.style = {
      visibility: init.style?.visibility ?? "visible",
      display: init.style?.display ?? "block",
    };
    this.children = init.children ?? [];
    for (const child of this.children) {
      child.parentElement = this;
    }
    this.classList = {
      contains: (cls: string) => this.classes.has(cls),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: this.rect.width, bottom: this.rect.height, ...this.rect };
  }

  querySelectorAll(selectorList: string): MockElement[] {
    const selectors = selectorList.split(",").map((s) => s.trim()).filter(Boolean);
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (selectors.some((sel) => matchesCompoundSelector(child, sel))) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selectorList: string): MockElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

function matchesSimpleSelector(el: MockElement, raw: string): boolean {
  let rest = raw.trim();
  const attrMatches = Array.from(rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g));
  rest = rest.replace(/\[[^\]]+\]/g, "");

  for (const match of attrMatches) {
    const attrValue = el.getAttribute(match[1]);
    if (match[2] !== undefined) {
      if (attrValue !== match[2]) return false;
    } else if (attrValue === null) {
      return false;
    }
  }

  const classMatches = Array.from(rest.matchAll(/\.([A-Za-z0-9_-]+)/g));
  rest = rest.replace(/\.[A-Za-z0-9_-]+/g, "").trim();

  for (const match of classMatches) {
    if (!el.classList.contains(match[1])) return false;
  }

  if (rest && el.tagName !== rest.toUpperCase()) {
    return false;
  }

  return true;
}

function matchesCompoundSelector(el: MockElement, selector: string): boolean {
  const parts = selector.trim().split(/\s+(?![^\[]*\])/);
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur: MockElement | null = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimpleSelector(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function makeMockDocument(rootChildren: MockElement[]) {
  const root = new MockElement({ tag: "BODY", children: rootChildren });
  const byId = (node: MockElement, id: string): MockElement | null => {
    if (node.id === id) return node;
    for (const child of node.children) {
      const found = byId(child, id);
      if (found) return found;
    }
    return null;
  };
  return {
    document: {
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
      querySelector: (sel: string) => root.querySelector(sel),
      getElementById: (id: string) => byId(root, id),
    },
    getComputedStyle: (el: MockElement) => el.style,
  };
}

function runProbeScriptOnMockDom(rootChildren: MockElement[]): ViewSwitcherProbe {
  const { document, getComputedStyle } = makeMockDocument(rootChildren);
  const fn = new Function("document", "getComputedStyle", `return (${getViewSwitcherProbeScript().trim()});`);
  return fn(document, getComputedStyle) as ViewSwitcherProbe;
}

function actionTab(label: string, selected: boolean, extraClasses: string[] = []): MockElement {
  return new MockElement({
    tag: "LI",
    classes: ["action-item", ...(selected ? ["checked"] : []), ...extraClasses],
    attrs: { "aria-selected": selected ? "true" : "false" },
    children: [
      new MockElement({
        tag: "A",
        classes: ["action-label"],
        attrs: { "aria-label": label },
        text: label,
      }),
    ],
  });
}

describe("agent detection helpers", () => {
  it("maps side-panel labels (including keybindings, badges, and sections) to agent kinds", () => {
    expect(mapAgentLabelToKind("Claude Code")).toBe("claude-code");
    expect(mapAgentLabelToKind("Claude Code (Ctrl+Escape)")).toBe("claude-code");
    expect(mapAgentLabelToKind("Claude Code - 1 unread")).toBe("claude-code");
    expect(mapAgentLabelToKind("Codex")).toBe("codex");
    expect(mapAgentLabelToKind("OpenAI Codex (Ctrl+Shift+L)")).toBe("codex");
    expect(mapAgentLabelToKind("Kilo Code")).toBe("kilo-code");
    expect(mapAgentLabelToKind("Kimi Code")).toBe("kimi-code");
    expect(mapAgentLabelToKind("Antigravity")).toBe("antigravity");
    expect(mapAgentLabelToKind("Antigravity Section")).toBe("antigravity");
    expect(mapAgentLabelToKind("Google Antigravity")).toBe("antigravity");
    // Editor toolbar launcher actions must not be mistaken for view tabs
    expect(mapAgentLabelToKind("Claude Code: Open")).toBe("unknown");
    expect(mapAgentLabelToKind("Open Codex Sidebar")).toBe("unknown");
    expect(mapAgentLabelToKind("Explorer (Ctrl+Shift+E)")).toBe("unknown");
    expect(mapAgentLabelToKind("Unknown")).toBe("unknown");
  });

  it("maps iframe target urls to agent kinds", () => {
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=Anthropic.claude-code"
      )
    ).toBe("claude-code");
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=openai.chatgpt"
      )
    ).toBe("codex");
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=openai.codex"
      )
    ).toBe("codex");
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=kilocode.kilo-code"
      )
    ).toBe("kilo-code");
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=moonshot-ai.kimi-code"
      )
    ).toBe("kimi-code");
    expect(
      mapTargetUrlToAgent(
        "vscode-webview://123?extensionId=google.google-antigravity"
      )
    ).toBe("antigravity");
  });

  it("groups page targets with direct and nested cross-origin iframe targets (including Antigravity)", () => {
    const targets: CdpTarget[] = [
      {
        id: "page-1",
        type: "page",
        title: "Repo A - Visual Studio Code",
        url: "https://page-a",
        webSocketDebuggerUrl: "ws://page-a",
      },
      {
        id: "iframe-claude",
        type: "iframe",
        title: "",
        url: "vscode-webview://?extensionId=Anthropic.claude-code",
        webSocketDebuggerUrl: "ws://iframe-claude",
        parentId: "page-1",
      },
      {
        id: "iframe-agy-outer",
        type: "iframe",
        title: "",
        url: "vscode-webview://?extensionId=google.google-antigravity",
        webSocketDebuggerUrl: "ws://iframe-agy-outer",
        parentId: "page-1",
      },
      {
        id: "iframe-agy-inner",
        type: "iframe",
        title: "Chat - Repo A - Antigravity",
        url: "http://127.0.0.1:43001/?extensionView=true&extensionVariant=vs-code",
        webSocketDebuggerUrl: "ws://iframe-agy-inner",
        parentId: "iframe-agy-outer",
      },
      {
        id: "page-2",
        type: "page",
        title: "Repo B - Visual Studio Code",
        url: "https://page-b",
        webSocketDebuggerUrl: "ws://page-b",
      },
      {
        id: "iframe-kilo",
        type: "iframe",
        title: "",
        url: "vscode-webview://?extensionId=kilocode.kilo-code",
        webSocketDebuggerUrl: "ws://iframe-kilo",
        parentId: "page-2",
      },
    ];

    const groups = groupTargetsByPage(targets);
    expect(groups).toHaveLength(2);
    expect(groups[0].page.id).toBe("page-1");
    expect(groups[0].iframes.map((target) => target.id)).toEqual([
      "iframe-claude",
      "iframe-agy-outer",
      "iframe-agy-inner",
    ]);
    expect(groups[1].page.id).toBe("page-2");
    expect(groups[1].iframes.map((target) => target.id)).toEqual([
      "iframe-kilo",
    ]);
  });

  it("switches activeAgent accurately across Claude Code, Codex, Antigravity, Kimi Code, and Kilo Code in secondary side bar even when primary activity bar has Explorer selected", () => {
    const group = {
      page: {
        id: "page-reprompty",
        type: "page",
        title: "claude-panel-model.ts - Reprompty - Visual Studio Code",
        url: "vscode-file://vscode-app/workbench.html",
        webSocketDebuggerUrl: "ws://page",
      },
      // Claude Code iframe was opened first and stays alive in CDP /json
      iframes: [
        {
          id: "iframe-claude",
          type: "iframe",
          title: "",
          url: "vscode-webview://abc/index.html?extensionId=Anthropic.claude-code",
          webSocketDebuggerUrl: "ws://claude",
          parentId: "page-reprompty",
        },
      ],
    };

    const buildDomWithActiveAuxTab = (activeAuxTab: string) => [
      // 1. Primary Activity Bar (first in DOM, Explorer is checked!)
      new MockElement({
        id: "workbench.parts.activitybar",
        rect: { width: 48, height: 624 },
        children: [
          new MockElement({
            tag: "UL",
            classes: ["actions-container"],
            attrs: { "aria-label": "Active View Switcher" },
            rect: { width: 48, height: 624 },
            children: [
              actionTab("Explorer (Ctrl+Shift+E)", true),
              actionTab("Search (Ctrl+Shift+F)", false),
              actionTab("Source Control - 4 pending changes", false),
            ],
          }),
        ],
      }),
      // 2. Primary Side Bar
      new MockElement({
        id: "workbench.parts.sidebar",
        rect: { width: 170, height: 624 },
        children: [
          new MockElement({
            classes: ["composite", "title"],
            children: [new MockElement({ tag: "H2", text: "Explorer" })],
          }),
        ],
      }),
      // 3. Editor Toolbar (launcher buttons that must be ignored)
      new MockElement({
        id: "workbench.parts.editor",
        rect: { width: 800, height: 35 },
        children: [
          new MockElement({
            tag: "UL",
            classes: ["actions-container"],
            attrs: { "aria-label": "Editor actions" },
            children: [
              actionTab("Claude Code: Open", false, ["menu-entry"]),
              actionTab("Kilo Code", false, ["menu-entry"]),
              actionTab("Open Codex Sidebar", false, ["menu-entry"]),
            ],
          }),
        ],
      }),
      // 4. Bottom Panel (hidden)
      new MockElement({
        id: "workbench.parts.panel",
        rect: { width: 0, height: 0 },
        children: [
          new MockElement({
            tag: "UL",
            classes: ["actions-container"],
            attrs: { "aria-label": "Active View Switcher" },
            rect: { width: 0, height: 0 },
            children: [
              actionTab("Problems", false),
              actionTab("Terminal", false),
            ],
          }),
        ],
      }),
      // 5. Secondary Side Bar (Auxiliary Bar) where the AI agent extensions live
      new MockElement({
        id: "workbench.parts.auxiliarybar",
        rect: { width: 1600, height: 752 },
        children: [
          new MockElement({
            classes: ["composite-bar"],
            children: [
              new MockElement({
                tag: "UL",
                classes: ["actions-container"],
                attrs: { "aria-label": "Active View Switcher" },
                rect: { width: 468, height: 35 },
                children: [
                  actionTab("Antigravity", activeAuxTab === "Antigravity"),
                  actionTab("Claude Code", activeAuxTab === "Claude Code"),
                  actionTab("Codex", activeAuxTab === "Codex"),
                  actionTab("Kimi Code", activeAuxTab === "Kimi Code"),
                  actionTab("Kilo Code", activeAuxTab === "Kilo Code"),
                  actionTab("Cline", activeAuxTab === "Cline"),
                ],
              }),
            ],
          }),
        ],
      }),
    ];

    for (const [tabLabel, expectedAgent] of [
      ["Claude Code", "claude-code"],
      ["Codex", "codex"],
      ["Antigravity", "antigravity"],
      ["Kimi Code", "kimi-code"],
      ["Kilo Code", "kilo-code"],
    ] as const) {
      const probe = runProbeScriptOnMockDom(buildDomWithActiveAuxTab(tabLabel));
      const state = buildWindowAgentState(group, probe);
      expect(state.activeAgent).toBe(expectedAgent);
      expect(state.availableAgents).toEqual([
        "claude-code",
        "antigravity",
        "codex",
        "kimi-code",
        "kilo-code",
      ]);
    }
  });

  it("detects a single-view auxiliary bar with no tab strip via its header or visible webview", () => {
    const group = {
      page: {
        id: "page-cv",
        type: "page",
        title: "CV_Project - Visual Studio Code",
        url: "vscode-file://vscode-app/workbench.html",
        webSocketDebuggerUrl: "ws://page-cv",
      },
      iframes: [
        {
          id: "iframe-agy",
          type: "iframe",
          title: "",
          url: "vscode-webview://xyz/index.html?extensionId=google.google-antigravity",
          webSocketDebuggerUrl: "ws://agy",
          parentId: "page-cv",
        },
      ],
    };

    const probe = runProbeScriptOnMockDom([
      new MockElement({
        id: "workbench.parts.activitybar",
        rect: { width: 48, height: 600 },
        children: [
          new MockElement({
            tag: "UL",
            classes: ["actions-container"],
            attrs: { "aria-label": "Active View Switcher" },
            children: [actionTab("Explorer (Ctrl+Shift+E)", true)],
          }),
        ],
      }),
      new MockElement({
        id: "workbench.parts.auxiliarybar",
        rect: { width: 1080, height: 750 },
        children: [
          new MockElement({
            classes: ["composite", "title"],
            children: [new MockElement({ tag: "H2", text: "Antigravity" })],
          }),
        ],
      }),
      new MockElement({
        tag: "IFRAME",
        classes: ["webview", "ready"],
        attrs: { src: "vscode-webview://abc/index.html?extensionId=Anthropic.claude-code" },
        style: { visibility: "hidden", display: "inline" },
        rect: { width: 300, height: 150 },
      }),
      new MockElement({
        tag: "IFRAME",
        classes: ["webview", "ready"],
        attrs: { src: "vscode-webview://xyz/index.html?extensionId=google.google-antigravity" },
        style: { visibility: "visible", display: "inline" },
        rect: { width: 1080, height: 750 },
      }),
    ]);

    const state = buildWindowAgentState(group, probe);
    expect(state.activeAgent).toBe("antigravity");
  });

  it("detects an agent hosted in the primary side bar when the secondary side bar has no active agent", () => {
    const group = {
      page: {
        id: "page-primary",
        type: "page",
        title: "Backend - Visual Studio Code",
        url: "vscode-file://vscode-app/workbench.html",
        webSocketDebuggerUrl: "ws://page-primary",
      },
      iframes: [],
    };

    const probe = runProbeScriptOnMockDom([
      new MockElement({
        id: "workbench.parts.activitybar",
        rect: { width: 48, height: 600 },
        children: [
          new MockElement({
            tag: "UL",
            classes: ["actions-container"],
            attrs: { "aria-label": "Active View Switcher" },
            children: [
              actionTab("Explorer (Ctrl+Shift+E)", false),
              actionTab("Codex", true),
            ],
          }),
        ],
      }),
      new MockElement({
        id: "workbench.parts.sidebar",
        rect: { width: 420, height: 600 },
      }),
      new MockElement({
        id: "workbench.parts.auxiliarybar",
        rect: { width: 0, height: 0 },
      }),
    ]);

    const state = buildWindowAgentState(group, probe);
    expect(state.activeAgent).toBe("codex");
    expect(state.availableAgents).toEqual(["codex"]);
  });

  it("matches window agent state by the visible VS Code title", () => {
    const states: WindowAgentState[] = [
      {
        pageTitle: "Mascot.txt - Reprompty - Visual Studio Code",
        activeAgent: "codex",
        availableAgents: ["claude-code", "codex", "antigravity"],
      },
      {
        pageTitle: "mcp_settings.json - Aperant-MCP - Visual Studio Code",
        activeAgent: "antigravity",
        availableAgents: ["claude-code", "antigravity"],
      },
    ];

    expect(
      findWindowAgentState(
        states,
        "Mascot.txt - Reprompty - Visual Studio Code"
      )?.activeAgent
    ).toBe("codex");
    expect(
      findWindowAgentState(states, "Reprompty - Visual Studio Code")
        ?.activeAgent
    ).toBe("codex");
    expect(
      findWindowAgentState(states, "Aperant-MCP - Visual Studio Code")
        ?.activeAgent
    ).toBe("antigravity");
  });

  it("resolves background route from the active agent on both Linux and Windows", () => {
    for (const resolveBackgroundRoute of [resolveWindowsRoute, resolveLinuxRoute]) {
      expect(
        resolveBackgroundRoute("claude-code", ["claude-code", "codex"], false)
      ).toBe("cdp-claude");
      expect(
        resolveBackgroundRoute("codex", ["claude-code", "codex"], false)
      ).toBe("cdp-codex");
      expect(
        resolveBackgroundRoute("antigravity", ["claude-code", "antigravity"], false)
      ).toBe("cdp-antigravity");
      expect(
        resolveBackgroundRoute("kimi-code", ["kimi-code"], false)
      ).toBe("cdp-kimi");
      expect(resolveBackgroundRoute("kilo-code", ["kilo-code"], true)).toBe(
        "ipc-kilo"
      );
      expect(resolveBackgroundRoute("kilo-code", ["kilo-code"], false)).toBe(
        "cdp-kilo"
      );
      expect(
        resolveBackgroundRoute("unknown", ["claude-code", "codex"], false)
      ).toBe("cdp-codex");
      expect(resolveBackgroundRoute("unknown", ["claude-code"], false)).toBe(
        "foreground"
      );
    }
  });

  it("identifies popped-out floating VS Code tab windows (about:blank) as auxiliary", () => {
    expect(isAuxiliaryEditorPage({ url: "about:blank" })).toBe(true);
    expect(isAuxiliaryEditorPage({ url: " ABOUT:BLANK " })).toBe(true);
    expect(
      isAuxiliaryEditorPage({
        url: "vscode-file://vscode-app/opt/visual-studio-code/resources/app/out/vs/code/electron-browser/workbench/workbench.html",
      })
    ).toBe(false);
    expect(
      findWindowAgentState(
        [
          {
            pageTitle: "expected_output.txt - Untitled (Workspace) - Visual Studio Code",
            activeAgent: "unknown",
            availableAgents: [],
          },
          {
            pageTitle: "lesson.md - Untitled (Workspace) - Visual Studio Code",
            activeAgent: "unknown",
            availableAgents: [],
            isAuxiliary: true,
          },
        ],
        "lesson.md - Untitled (Workspace) - Visual Studio Code"
      )?.isAuxiliary
    ).toBe(true);
  });
});
