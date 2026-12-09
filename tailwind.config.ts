import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/webview/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        hive: {
          bg: "var(--vscode-sideBar-background, #1e1e1e)",
          surface: "var(--vscode-editor-background, #252526)",
          border: "var(--vscode-panel-border, #3c3c3c)",
          fg: "var(--vscode-foreground, #cccccc)",
          muted: "var(--vscode-descriptionForeground, #9d9d9d)",
          accent: "var(--vscode-button-background, #0e639c)",
          accentHover: "var(--vscode-button-hoverBackground, #1177bb)",
          accentFg: "var(--vscode-button-foreground, #ffffff)",
          inputBg: "var(--vscode-input-background, #3c3c3c)",
          inputFg: "var(--vscode-input-foreground, #cccccc)",
          inputBorder: "var(--vscode-input-border, #3c3c3c)",
          badgeBg: "var(--vscode-badge-background, #4d4d4d)",
          badgeFg: "var(--vscode-badge-foreground, #ffffff)",
          error: "var(--vscode-errorForeground, #f48771)",
          warn: "var(--vscode-editorWarning-foreground, #cca700)",
          success: "var(--vscode-testing-iconPassed, #73c991)",
        },
      },
    },
  },
  plugins: [],
};

export default config;
