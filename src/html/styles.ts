// Panel stylesheet. Colours and fonts come from Orca's `--orca-*` theme variables, which Orca updates in
// place on theme changes, so light/dark switching needs no code.
export const PANEL_CSS = `
*, *::before, *::after { box-sizing: border-box; }
/* Classes below set \`display\`; keep the \`hidden\` attribute authoritative. */
[hidden] { display: none !important; }
html, body { height: 100%; margin: 0; }
body {
  font: 13px/1.5 var(--orca-font-sans, system-ui, sans-serif);
  color: var(--orca-foreground);
  background: var(--orca-background);
  overflow: hidden;
}
button, input, select, textarea { font: inherit; color: inherit; }
.app { display: flex; flex-direction: column; height: 100vh; min-height: 0; }

/* Header and tabs */
.topbar { display: flex; align-items: center; gap: 8px; padding: 8px 10px 0; flex: none; }
.title { font-weight: 600; font-size: 14px; margin-right: auto; white-space: nowrap; }
.tabs { display: flex; gap: 2px; padding: 6px 10px 0; border-bottom: 1px solid var(--orca-border); flex: none; }
.tab-btn {
  border: 0; background: none; padding: 6px 10px; cursor: pointer; color: var(--orca-muted-foreground);
  border-bottom: 2px solid transparent; margin-bottom: -1px;
}
.tab-btn[aria-selected="true"] { color: var(--orca-foreground); border-bottom-color: var(--orca-primary); font-weight: 600; }
.view { display: none; flex: 1; min-height: 0; }
.view.active { display: flex; flex-direction: column; }
.view-scroll { overflow-y: auto; padding: 10px; gap: 10px; }

/* Generic controls */
.btn {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; cursor: pointer; white-space: nowrap;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); background: var(--orca-card);
}
.btn:hover:not(:disabled) { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.btn:disabled { opacity: .55; cursor: default; }
.btn.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); border-color: transparent; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--orca-primary); color: var(--orca-primary-foreground); }
.btn.ghost { background: none; border-color: transparent; }
.btn.danger { color: var(--orca-destructive); }
.btn.sm { padding: 2px 8px; font-size: 12px; }
.btn.icon { padding: 4px 7px; }
.row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.row.between { justify-content: space-between; }
.grow { flex: 1; min-width: 0; }
select, input[type="text"], input[type="password"], textarea {
  width: 100%; padding: 5px 8px; border: 1px solid var(--orca-input, var(--orca-border));
  border-radius: var(--orca-radius, 6px); background: var(--orca-background);
}
select:focus, input:focus, textarea:focus, .btn:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 0; }
label.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--orca-muted-foreground); }
label.check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; cursor: pointer; }
.muted { color: var(--orca-muted-foreground); }
.small { font-size: 12px; }
.badge {
  display: inline-block; padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 18px;
  background: var(--orca-muted); color: var(--orca-muted-foreground); white-space: nowrap;
}
.badge.accent { background: var(--orca-primary); color: var(--orca-primary-foreground); }
.badge.ok { background: color-mix(in srgb, #22a06b 22%, transparent); color: inherit; }
.badge.warn { background: color-mix(in srgb, #d97706 25%, transparent); color: inherit; }
.badge.bad { background: color-mix(in srgb, var(--orca-destructive) 25%, transparent); color: inherit; }
.spinner {
  width: 12px; height: 12px; border-radius: 50%; display: inline-block; flex: none;
  border: 2px solid var(--orca-border); border-top-color: var(--orca-primary); animation: spin .8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* Banners */
.banners { display: flex; flex-direction: column; gap: 6px; padding: 0 10px; flex: none; }
.banners:not(:empty) { padding-top: 8px; }
.banner {
  display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border-radius: var(--orca-radius, 6px);
  font-size: 12px; border: 1px solid var(--orca-border); word-break: break-word;
}
.banner .text { flex: 1; }
.banner.error { border-color: var(--orca-destructive); background: color-mix(in srgb, var(--orca-destructive) 10%, transparent); }
.banner.warning { border-color: #d97706; background: color-mix(in srgb, #d97706 10%, transparent); }
.banner.info { border-color: #22a06b; background: color-mix(in srgb, #22a06b 10%, transparent); }
.banner .close { border: 0; background: none; cursor: pointer; padding: 0 2px; color: var(--orca-muted-foreground); }

/* Chat view */
.chat-top { display: flex; flex-direction: column; gap: 8px; padding: 8px 10px 0; flex: none; }
.ws-box { border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); padding: 6px 8px; background: var(--orca-muted); display: flex; flex-direction: column; gap: 6px; }
.chip {
  border: 1px solid var(--orca-border); border-radius: 999px; padding: 1px 10px; cursor: pointer;
  background: var(--orca-card); font-size: 12px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.chip[aria-pressed="true"] { background: var(--orca-primary); color: var(--orca-primary-foreground); border-color: transparent; }
.out-head { display: flex; align-items: center; gap: 6px; padding: 8px 10px 4px; flex: none; font-size: 12px; }
.out-head .label { font-weight: 600; color: var(--orca-muted-foreground); margin-right: auto; }
.messages-wrap { position: relative; flex: 1; min-height: 80px; margin: 0 10px; }
.messages {
  position: absolute; inset: 0; overflow-y: auto; overscroll-behavior: contain;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); padding: 8px;
  display: flex; flex-direction: column; gap: 8px;
}
.msg-list { display: flex; flex-direction: column; gap: 10px; }
.load-earlier { display: flex; justify-content: center; }
.empty { margin: auto; text-align: center; padding: 16px; max-width: 360px; }
.empty .head { font-weight: 600; margin-bottom: 4px; }
.jump {
  position: absolute; right: 14px; bottom: 10px; z-index: 2; box-shadow: 0 2px 8px rgba(0,0,0,.25);
}
/* Chat bubbles: mine on the right in a soft blue, the agent's on the left in a neutral grey. Both are mixed
   from the theme background, so they stay low-contrast and readable in light and dark themes. (A fixed
   hue, because --orca-primary is near-black/near-white in some themes.) */
.msg {
  --bubble: color-mix(in srgb, var(--orca-foreground) 6%, var(--orca-background));
  --bubble-edge: color-mix(in srgb, var(--orca-foreground) 10%, var(--orca-background));
  align-self: flex-start; width: fit-content; min-width: 140px; max-width: 88%;
  padding: 7px 12px 8px; border: 1px solid var(--bubble-edge); border-radius: 14px 14px 14px 4px;
  background: var(--bubble); color: var(--orca-foreground);
  /* Off-screen cards skip layout and paint; the browser remembers their real size once rendered. */
  content-visibility: auto; contain-intrinsic-size: auto 320px auto 160px;
}
.msg.user {
  --bubble: color-mix(in srgb, #4f8ef7 15%, var(--orca-background));
  --bubble-edge: color-mix(in srgb, #4f8ef7 26%, var(--orca-background));
  align-self: flex-end; border-radius: 14px 14px 4px 14px;
}
.msg .md code, .msg .md pre { background: color-mix(in srgb, var(--orca-foreground) 7%, var(--bubble)); }
.msg .md pre code { background: none; }
.msg-meta { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--orca-muted-foreground); }
.msg-meta .who { font-weight: 600; }
/* Green mixed with the text colour: darker on light themes, lighter on dark ones, readable on both. */
.msg.assistant .msg-meta .who { color: color-mix(in srgb, #22a06b 78%, var(--orca-foreground)); }
.msg-meta time { margin-left: auto; opacity: .85; }
.msg-trunc { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; color: var(--orca-muted-foreground); margin-top: 4px; }

/* Rendered Markdown */
.md { overflow-wrap: anywhere; }
.md.pending { white-space: pre-wrap; margin: 4px 0 2px; }
.md > :first-child { margin-top: 4px; }
.md > :last-child { margin-bottom: 2px; }
.md p, .md ul, .md ol, .md blockquote, .md table, .md pre { margin: 6px 0; }
.md h1, .md h2, .md h3, .md h4 { margin: 10px 0 4px; line-height: 1.3; }
.md h1 { font-size: 16px; } .md h2 { font-size: 15px; } .md h3, .md h4 { font-size: 14px; }
.md ul, .md ol { padding-left: 20px; }
.md a { color: var(--orca-primary); text-decoration: underline; cursor: pointer; }
.md code { font-family: var(--orca-font-mono, ui-monospace, monospace); font-size: 12px; background: var(--orca-muted); padding: 0 4px; border-radius: 4px; }
.md pre { position: relative; background: var(--orca-muted); border-radius: var(--orca-radius, 6px); padding: 8px 10px; overflow-x: auto; }
.md pre code { background: none; padding: 0; white-space: pre; }
.md pre .copy-code { position: absolute; top: 4px; right: 4px; opacity: 0; transition: opacity .15s; }
.md pre:hover .copy-code, .md pre .copy-code:focus-visible { opacity: 1; }
.md blockquote { border-left: 3px solid var(--orca-border); padding-left: 8px; color: var(--orca-muted-foreground); }
.md table { border-collapse: collapse; display: block; overflow-x: auto; }
.md th, .md td { border: 1px solid var(--orca-border); padding: 3px 6px; text-align: left; }
.md hr { border: 0; border-top: 1px solid var(--orca-border); }

/* Bot handoff and composer */
.handoff { margin: 8px 10px 0; padding: 8px; border: 1px solid var(--orca-primary); border-radius: var(--orca-radius, 6px); background: var(--orca-card); display: flex; flex-direction: column; gap: 6px; flex: none; }
.handoff textarea { font-family: var(--orca-font-mono, monospace); font-size: 12px; }
.composer { padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 6px; flex: none; }
.composer textarea { resize: none; min-height: 64px; max-height: 40vh; line-height: 1.45; }
.hint { font-size: 11px; color: var(--orca-muted-foreground); }

/* History and settings */
.card { border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); padding: 8px 10px; background: var(--orca-card); display: flex; flex-direction: column; gap: 4px; }
.card .t { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card .p { font-size: 12px; color: var(--orca-muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list { display: flex; flex-direction: column; gap: 8px; }
.form { display: flex; flex-direction: column; gap: 10px; max-width: 640px; }
.loading { display: flex; align-items: center; gap: 8px; padding: 16px; justify-content: center; color: var(--orca-muted-foreground); }
`
