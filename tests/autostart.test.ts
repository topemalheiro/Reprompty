import { describe, expect, it } from "vitest";
import { isAutostartWindow, parseAutostartDesktopFile } from "../src/core/autostart.ts";

describe("autostart detection", () => {
  it("parses standard, flatpak, and disabled .desktop files", () => {
    const slack = parseAutostartDesktopFile(
      "/home/u/.config/autostart/com.slack.Slack.desktop",
      [
        "[Desktop Entry]",
        "Name=Slack",
        "Exec=/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=com.slack.Slack com.slack.Slack %U",
      ].join("\n")
    );
    expect(slack).not.toBeNull();
    expect(slack!.identifiers).toContain("com.slack.slack");
    expect(slack!.identifiers).toContain("slack");

    const disabled = parseAutostartDesktopFile(
      "/home/u/.config/autostart/old.desktop",
      "[Desktop Entry]\nName=Old\nExec=/usr/bin/old\nX-GNOME-Autostart-enabled=false\n"
    );
    expect(disabled).toBeNull();

    const hidden = parseAutostartDesktopFile(
      "/home/u/.config/autostart/hid.desktop",
      "[Desktop Entry]\nName=HiddenApp\nExec=/usr/bin/hid\nHidden=true\n"
    );
    expect(hidden).toBeNull();
  });

  it("matches autostart apps and Reprompty while keeping browsers/VS Code eligible", () => {
    const entries = [
      parseAutostartDesktopFile(
        "/home/u/.config/autostart/com.slack.Slack.desktop",
        "[Desktop Entry]\nName=Slack\nExec=/usr/bin/flatpak run com.slack.Slack\n"
      )!,
      parseAutostartDesktopFile(
        "/home/u/.config/autostart/eu.betterbird.Betterbird.desktop",
        "[Desktop Entry]\nName=Betterbird\nExec=/usr/bin/flatpak run eu.betterbird.Betterbird\n"
      )!,
      parseAutostartDesktopFile(
        "/home/u/.config/autostart/github-grid.desktop",
        "[Desktop Entry]\nName=GitHubGrid\nExec=/home/u/GitHubGrid/github-grid-bin\n"
      )!,
    ];

    expect(isAutostartWindow({ resourceClass: "Slack" }, entries)).toBe(true);
    expect(isAutostartWindow({ resourceClass: "eu.betterbird.Betterbird" }, entries)).toBe(true);
    expect(isAutostartWindow({ resourceClass: "reprompty" }, entries)).toBe(true);
    expect(isAutostartWindow({ resourceClass: "Microsoft-edge" }, entries)).toBe(false);
    expect(isAutostartWindow({ resourceClass: "code" }, entries)).toBe(false);
  });
});
