#!/usr/bin/env python3
"""Dino-Mail design review 01: layouts + components, printed to PDF via Chrome."""
import os
import re
import subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT_HTML = os.path.join(ROOT, "design-review.html")
OUT_PDF = os.path.join(ROOT, "dino-mail-design-review.pdf")
PROFILE = os.path.join(ROOT, ".chrome")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
TOTAL = 10

# The brand mark is the app's transparent dino glyph (same paths as
# app/public/dino-mail-mark.svg): inline SVG, no square/frame behind it.
with open(os.path.join(ROOT, "..", "app", "public", "dino-mail-mark.svg"), encoding="utf-8") as _fh:
    MARK_PATHS = re.findall(r'<path[^>]*\bd="([^"]+)"', _fh.read())

def mark(size=22, color="#161414"):
    paths = "".join(f'<path d="{d}" fill="{color}"/>' for d in MARK_PATHS)
    return (f'<svg width="{size}" height="{size}" viewBox="0 0 808 808" fill="none" '
            f'xmlns="http://www.w3.org/2000/svg" aria-hidden="true" '
            f'style="flex:none;display:block">{paths}</svg>')

# ---------------------------------------------------------------- tokens
C = dict(
    body="#F2F2F3", surface="#FFFFFF", muted="#F7F7F8", line="#E7E7E9", line2="#F0F0F1",
    ink="#141414", ink2="#3D3D3D", ink3="#5C5C5C", ink4="#8A8A8E", disabled="#A3A3A3",
    accent="#141414", on="#FFFFFF", info="#0074E2", success="#198100", warning="#FFCE2F", error="#C9303A",
)

CSS = """
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: Figtree, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  color: #141414; -webkit-print-color-adjust: exact; print-color-adjust: exact;
  background: #fff;
}
.page { width: 210mm; height: 297mm; padding: 13mm 14mm 11mm; position: relative; page-break-after: always; overflow: hidden; background: #fff; }
.page:last-child { page-break-after: auto; }
.foot { position: absolute; left: 14mm; right: 14mm; bottom: 6mm; display: flex; justify-content: space-between; font-size: 6.6pt; color: #9A9A9E; letter-spacing: .02em; }
.foot b { color: #5C5C5C; font-weight: 600; }

.eyebrow { font-size: 7pt; letter-spacing: .16em; text-transform: uppercase; color: #0074E2; font-weight: 700; }
h1 { font-size: 30pt; line-height: 1.02; margin: 3mm 0 0; letter-spacing: -.03em; font-weight: 700; }
h2 { font-size: 15pt; line-height: 1.15; margin: 1.6mm 0 0; letter-spacing: -.015em; }
h3 { font-size: 9.6pt; margin: 0 0 1.6mm; letter-spacing: -.01em; }
.lede { font-size: 9.2pt; line-height: 1.5; color: #5C5C5C; margin: 2.4mm 0 0; max-width: 158mm; }
.rule { height: 1px; background: #E7E7E9; margin: 4mm 0 3.4mm; }
.small { font-size: 7.4pt; line-height: 1.45; color: #5C5C5C; }
.tiny { font-size: 6.8pt; line-height: 1.42; color: #6E6E72; }
.mono { font-family: "SF Mono", Menlo, monospace; font-size: 6.4pt; color: #3D3D3D; }

/* artboards */
.board { position: relative; background: #fff; border: 1px solid #DEDEE1; border-radius: 14px; overflow: hidden; box-shadow: 0 1px 2px rgba(0,0,0,.04), 0 8px 24px rgba(0,0,0,.05); }
.board.tight { border-radius: 18px; }
.wrap { display: flex; justify-content: center; }

/* app chrome */
.top { height: 52px; display: flex; align-items: center; gap: 12px; padding: 0 16px; border-bottom: 1px solid #E7E7E9; background: #fff; }
.mark { display: block; flex: none; }
.brand { font-size: 11px; font-weight: 700; letter-spacing: -.01em; }
.search { flex: 1; max-width: 380px; height: 32px; border: 1px solid #E7E7E9; border-radius: 8px; background: #F7F7F8; display: flex; align-items: center; padding: 0 10px; font-size: 10px; color: #8A8A8E; gap: 6px; }
.spacer { flex: 1; }
.av { border-radius: 50%; background: #E8E8EA; display: grid; place-items: center; font-size: 9px; font-weight: 600; color: #5C5C5C; flex: none; }
.av.a1 { background: #E9EEF7; color: #33507A; }
.av.a2 { background: #EFEAE3; color: #6B563B; }
.av.a3 { background: #E7F0E9; color: #355C3E; }
.av.a4 { background: #F1E9EF; color: #6B3F5C; }

.shell { display: grid; height: calc(100% - 52px); }
.side { background: #F7F7F8; border-right: 1px solid #E7E7E9; padding: 10px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.comp { height: 32px; border-radius: 8px; background: #141414; color: #fff; display: flex; align-items: center; gap: 8px; padding: 0 10px; font-size: 10.5px; font-weight: 600; margin-bottom: 8px; }
.nav { height: 30px; display: flex; align-items: center; gap: 8px; padding: 0 8px; border-radius: 8px; font-size: 10.5px; color: #3D3D3D; }
.nav.on { background: #ECECEF; font-weight: 650; }
.nav .ic { width: 12px; height: 12px; border-radius: 3px; background: #D6D6DA; flex: none; }
.nav .cnt { margin-left: auto; font-size: 9px; color: #8A8A8E; }
.nav.on .cnt { color: #141414; }
.sect { font-size: 8px; letter-spacing: .12em; text-transform: uppercase; color: #9A9A9E; font-weight: 700; margin: 10px 8px 4px; }

.list { border-right: 1px solid #E7E7E9; display: flex; flex-direction: column; min-width: 0; background: #fff; }
.lhead { height: 44px; display: flex; align-items: center; gap: 8px; padding: 0 12px; border-bottom: 1px solid #F0F0F1; }
.ltitle { font-size: 11.5px; font-weight: 650; }
.pillbtn { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid #E7E7E9; font-size: 9px; color: #3D3D3D; display: inline-flex; align-items: center; gap: 4px; }
.mrow { display: flex; gap: 10px; padding: 10px 12px; border-bottom: 1px solid #F2F2F3; }
.mrow.sel { background: #F4F7FD; box-shadow: inset 2px 0 0 #0074E2; }
.mrow .meta { flex: 1; min-width: 0; }
.mrow .who { display: flex; justify-content: space-between; gap: 8px; font-size: 10px; font-weight: 600; }
.mrow .tm { font-size: 8.5px; color: #8A8A8E; font-weight: 500; }
.mrow .subj { font-size: 10px; margin-top: 2px; color: #141414; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mrow .prev { font-size: 9px; color: #8A8A8E; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mrow.unread .who { font-weight: 750; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: #0074E2; margin-top: 5px; flex: none; }

.reader { padding: 18px 24px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.rtool { display: flex; align-items: center; gap: 6px; }
.toolsq { width: 26px; height: 26px; border-radius: 7px; border: 1px solid #E7E7E9; display: grid; place-items: center; color: #5C5C5C; font-size: 10px; }
.rsubj { font-size: 15px; font-weight: 650; letter-spacing: -.01em; line-height: 1.25; }
.rmeta { display: flex; align-items: center; gap: 8px; font-size: 9px; color: #6E6E72; }
.line { height: 6px; border-radius: 3px; background: #EDEDEF; }
.line.s { height: 5px; }

.agent { border-left: 1px dashed #C9D6F0; background: #FAFBFF; padding: 12px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.agent .h { font-size: 9.5px; font-weight: 700; color: #1E3A8A; display: flex; justify-content: space-between; }
.bub { border-radius: 10px; padding: 7px 9px; font-size: 9px; line-height: 1.35; }
.bub.u { background: #E8EFFE; color: #1E3A8A; align-self: flex-end; max-width: 85%; }
.bub.a { background: #fff; border: 1px solid #DCE6FA; color: #3D3D3D; }
.bub .act { color: #1D4ED8; font-weight: 600; }
.agent .inp { margin-top: auto; height: 28px; border: 1px solid #DCE6FA; border-radius: 9px; background: #fff; display: flex; align-items: center; padding: 0 9px; font-size: 9px; color: #A3A3A3; }

/* buttons & controls for sheets */
.btn { height: 32px; padding: 0 12px; border-radius: 8px; font-size: 10.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; border: 1px solid transparent; }
.btn.primary { background: #141414; color: #fff; }
.btn.secondary { background: #fff; border-color: #DBDBDE; color: #141414; }
.btn.ghost { background: transparent; color: #3D3D3D; }
.btn.danger { background: #C9303A; color: #fff; }
.btn.disabled { background: #EFEFF1; color: #A3A3A3; }
.btn.lg { height: 40px; padding: 0 16px; font-size: 11.5px; border-radius: 10px; }
.btn.sm { height: 26px; padding: 0 9px; font-size: 9.5px; border-radius: 7px; }
.inp { height: 36px; border: 1px solid #DBDBDE; border-radius: 8px; background: #fff; display: flex; align-items: center; padding: 0 10px; font-size: 10.5px; color: #8A8A8E; }
.inp.focus { border-color: #141414; box-shadow: 0 0 0 3px rgba(20,20,20,.08); color: #141414; }
.inp.err { border-color: #C9303A; box-shadow: 0 0 0 3px rgba(201,48,58,.10); }
.lbl { font-size: 9.5px; font-weight: 600; color: #3D3D3D; margin-bottom: 5px; display: block; }
.help { font-size: 8.5px; color: #8A8A8E; margin-top: 5px; }
.badge { display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px; border-radius: 6px; font-size: 8.5px; font-weight: 650; }
.badge.neutral { background: #F0F0F1; color: #3D3D3D; }
.badge.info { background: #E6F1FC; color: #005EAE; }
.badge.success { background: #E7F3E3; color: #146B00; }
.badge.warn { background: #FFF6DA; color: #7A5A00; }
.badge.err { background: #FBE9EA; color: #A61E27; }
.tag { height: 22px; padding: 0 8px; border-radius: 999px; border: 1px solid #E7E7E9; font-size: 9px; display: inline-flex; align-items: center; gap: 4px; color: #3D3D3D; }
.tag.on { background: #141414; color: #fff; border-color: #141414; }
.kbd { height: 18px; min-width: 18px; padding: 0 5px; border-radius: 5px; border: 1px solid #DBDBDE; background: #fff; font-size: 8px; color: #5C5C5C; display: inline-flex; align-items: center; justify-content: center; font-family: "SF Mono", Menlo, monospace; }
.switch { width: 32px; height: 18px; border-radius: 999px; background: #141414; position: relative; }
.switch::after { content: ""; position: absolute; top: 2px; right: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; }
.switch.off { background: #D9D9DD; }
.switch.off::after { right: auto; left: 2px; }
.check { width: 16px; height: 16px; border-radius: 4px; background: #141414; display: grid; place-items: center; color: #fff; font-size: 9px; }
.check.off { background: #fff; border: 1px solid #C9C9CE; }

/* tables */
.tbl { width: 100%; border-collapse: collapse; }
.tbl th { text-align: left; font-size: 8px; letter-spacing: .1em; text-transform: uppercase; color: #8A8A8E; font-weight: 700; padding: 8px 10px; border-bottom: 1px solid #E7E7E9; background: #FAFAFB; }
.tbl td { font-size: 9.5px; padding: 10px; border-bottom: 1px solid #F0F0F1; color: #3D3D3D; }
.tbl td.nm { font-weight: 600; color: #141414; }

/* calendar */
.cal { display: grid; grid-template-columns: repeat(7, 1fr); grid-auto-rows: 1fr; height: 100%; border-top: 1px solid #E7E7E9; }
.cell { border-right: 1px solid #F0F0F1; border-bottom: 1px solid #F0F0F1; padding: 5px 6px; font-size: 8.5px; color: #8A8A8E; position: relative; }
.cell .d { font-weight: 600; color: #3D3D3D; }
.cell.today .d { color: #fff; background: #141414; border-radius: 999px; width: 16px; height: 16px; display: grid; place-items: center; }
.ev { margin-top: 4px; height: 16px; border-radius: 5px; background: #E9EEF7; color: #33507A; font-size: 7.5px; display: flex; align-items: center; padding: 0 4px; white-space: nowrap; overflow: hidden; }
.ev.g { background: #E7F0E9; color: #355C3E; }
.ev.w { background: #FBF3DD; color: #6B563B; }

/* booking */
.hero { padding: 22px 26px; }
.slots { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.slot { height: 30px; border: 1px solid #E1E1E5; border-radius: 8px; display: grid; place-items: center; font-size: 9px; color: #3D3D3D; }
.slot.on { background: #141414; color: #fff; border-color: #141414; }
.slot.off { color: #C4C4C9; background: #FAFAFB; }

/* annotations */
.pin { position: absolute; width: 17px; height: 17px; border-radius: 50%; background: #0074E2; color: #fff; font-size: 9.5px; font-weight: 700; display: grid; place-items: center; box-shadow: 0 0 0 3px rgba(0,116,226,.16); z-index: 5; }
.step { display: flex; align-items: center; gap: 2mm; }
.step .bx { flex: 1; border: 1px solid #E7E7E9; border-radius: 8px; padding: 2.2mm 2.4mm; background: #FCFCFD; }
.step .bx b { display: block; font-size: 7.2pt; }
.step .bx span { font-size: 6.2pt; color: #6E6E72; }
.step .ar { color: #9A9A9E; font-size: 9pt; }
.note { border-left: 2px solid #0074E2; background: #F7FAFF; padding: 2.6mm 3.2mm; font-size: 7.2pt; line-height: 1.5; color: #2F3B4A; }
.legend { display: grid; grid-template-columns: 1fr 1fr; gap: 1.6mm 6mm; margin-top: 3mm; }
.leg { display: flex; gap: 2mm; font-size: 6.9pt; line-height: 1.4; color: #3D3D3D; }
.leg .n { flex: none; width: 4.4mm; height: 4.4mm; border-radius: 50%; background: #0074E2; color: #fff; font-size: 6pt; font-weight: 700; display: grid; place-items: center; }
.leg b { font-weight: 650; }
.leg .v { color: #0074E2; font-family: "SF Mono", Menlo, monospace; font-size: 6.2pt; }

/* sheets */
.sheet { border: 1px solid #E7E7E9; border-radius: 12px; padding: 12px; background: #FCFCFD; }
.sheet .cap { font-size: 8px; letter-spacing: .1em; text-transform: uppercase; color: #8A8A8E; font-weight: 700; margin-bottom: 10px; }
.rowset { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.stack { display: flex; flex-direction: column; gap: 8px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 4mm; }
.grid3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4mm; }
.grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; }
.swatch { border: 1px solid #E7E7E9; border-radius: 8px; overflow: hidden; }
.swatch .c { height: 26px; }
.swatch .m { padding: 4px 6px; font-size: 6.6pt; }
.swatch .m b { display: block; font-size: 6.8pt; }
.swatch .m span { color: #8A8A8E; font-family: "SF Mono", Menlo, monospace; font-size: 5.8pt; }
.typo { display: flex; align-items: baseline; gap: 4mm; border-bottom: 1px solid #F0F0F1; padding: 2mm 0; }
.typo .t { flex: 1; }
.typo .m { font-family: "SF Mono", Menlo, monospace; font-size: 6pt; color: #8A8A8E; width: 24mm; text-align: right; }
.ruler { display: flex; align-items: flex-end; gap: 3px; height: 18mm; }
.ruler div { background: #141414; border-radius: 2px 2px 0 0; width: 5mm; opacity: .85; }
.ruler .lb { font-size: 5.6pt; color: #8A8A8E; text-align: center; margin-top: 1mm; }
.rad { display: flex; gap: 6mm; align-items: flex-end; }
.rad .r { text-align: center; font-size: 6.4pt; color: #5C5C5C; }
.rad .r i { display: block; width: 16mm; height: 16mm; background: #fff; border: 1px solid #C9C9CE; margin-bottom: 1.4mm; }
table.dec { width: 100%; border-collapse: collapse; }
table.dec th { text-align: left; font-size: 6.4pt; text-transform: uppercase; letter-spacing: .1em; color: #8A8A8E; padding: 1.6mm 2mm; border-bottom: 1px solid #D9D9DD; }
table.dec td { font-size: 7.4pt; padding: 1.8mm 2mm; border-bottom: 1px solid #F0F0F1; vertical-align: top; }
table.dec td.v { font-family: "SF Mono", Menlo, monospace; font-size: 6.8pt; color: #0074E2; }
"""

def foot(n):
    return (f'<div class="foot"><span><b>Dino-Mail</b> · design review 01 · Astryx neutral theme</span>'
            f'<span>{n:02d} / {TOTAL}</span></div>')

def pin(n, x, y):
    return f'<div class="pin" style="left:{x}px;top:{y}px">{n}</div>'

def legend(items):
    out = "".join(f'<div class="leg"><div class="n">{i+1}</div><div><b>{t}</b> '
                  f'<span class="v">{v}</span><br/>{d}</div></div>' for i, (t, v, d) in enumerate(items))
    return f'<div class="legend">{out}</div>'

def topbar(search="Search mail, people, events", mailboxes=True):
    mb = ('<div class="pillbtn">support@dino-mail.app ▾</div>' if mailboxes else '')
    return f'''<div class="top">{mark(22)}<div class="brand">Dino-Mail</div>{mb}
      <div class="search">⌕ {search}<span class="spacer"></span><span class="kbd">/</span></div>
      <div class="spacer"></div><div class="pillbtn">⌘K</div><div class="av a1" style="width:26px;height:26px">AT</div></div>'''

def sidebar(active="Inbox"):
    items = [("Inbox", "12"), ("Starred", ""), ("Snoozed", ""), ("Sent", ""), ("Drafts", "3"),
             ("Archive", ""), ("Spam", "2"), ("Trash", "")]
    nav = "".join(f'<div class="nav{" on" if n == active else ""}"><span class="ic"></span>{n}'
                  f'{f"<span class=cnt>{c}</span>" if c else ""}</div>' for n, c in items)
    return f'''<aside class="side"><div class="comp">✎ Compose</div>{nav}
      <div class="sect">Labels</div>
      <div class="nav"><span class="ic"></span>Work</div>
      <div class="nav"><span class="ic"></span>Clients</div>
      <div class="nav"><span class="ic"></span>Newsletters</div></aside>'''

def mail_rows():
    rows = [
        ("a1", "AC", "Acme Studio", "Contract renewal — Q1", "Ana sent the signed copy and asks…", "10:24"),
        ("a2", "MK", "Maya Kern", "Re: booking link for Thursday", "Thursday 14:30 works. I moved the…", "09:58"),
        ("a3", "GH", "GitHub", "[dino-mail] PR #42 merged", "feat: role-gated admin routes", "09:12"),
        ("a4", "ST", "Stripe", "Payment received", "€49.00 from Acme Studio", "Yesterday"),
        ("a1", "NL", "Notion", "What changed in your workspace", "3 pages edited · 2 comments", "Yesterday"),
        ("a2", "AN", "Ana Pop", "Invoice #2026-018", "Attached the PDF, due in 14 days.", "Mon"),
    ]
    out = []
    for cls, init, who, subj, prev, tm in rows:
        unread = " unread" if tm in ("10:24", "09:12") else ""
        dot = '<span class="dot"></span>' if unread else ""
        out.append(f'''<div class="mrow{unread}{" sel" if who == "Acme Studio" else ""}">
          <div class="av {cls}" style="width:28px;height:28px">{init}</div>
          <div class="meta"><div class="who"><span>{who}</span><span class="tm">{tm}</span></div>
          <div class="subj">{subj}</div><div class="prev">{prev}</div></div>{dot}</div>''')
    return "".join(out)

def reader_pane():
    return f'''<main class="reader">
      <div class="rtool"><span class="toolsq">↩</span><span class="toolsq">↪</span><span class="toolsq">🗄</span>
        <span class="toolsq">⋯</span><div class="spacer"></div><span class="pillbtn">Reply</span>
        <span class="pillbtn" style="background:#141414;color:#fff;border-color:#141414">Forward</span></div>
      <div class="rsubj">Contract renewal — Q1</div>
      <div class="rmeta"><div class="av a1" style="width:22px;height:22px">AC</div>
        <b style="color:#141414">Acme Studio</b> &lt;ana@acme.studio&gt; · to me · 10:24</div>
      <div style="height:1px;background:#F0F0F1;margin:2px 0"></div>
      <div class="line" style="width:96%"></div><div class="line" style="width:92%"></div>
      <div class="line" style="width:97%"></div><div class="line" style="width:78%"></div>
      <div style="height:6px"></div>
      <div class="line s" style="width:88%"></div><div class="line s" style="width:94%"></div>
      <div class="line s" style="width:64%"></div>
      <div style="height:10px"></div>
      <div style="border:1px solid #E7E7E9;border-radius:10px;padding:9px;display:flex;gap:8px;align-items:center">
        <div style="width:26px;height:30px;border-radius:5px;background:#F0F0F1"></div>
        <div><div style="font-size:9px;font-weight:600">contract-2026.pdf</div>
        <div style="font-size:8px;color:#8A8A8E">248 KB · PDF</div></div>
        <div class="spacer"></div><span class="pillbtn">Open</span></div>
    </main>'''

def agent_pane():
    return f'''<aside class="agent"><div class="h"><span>Assistant</span><span style="color:#8A8A8E;font-weight:500">support@</span></div>
      <div class="bub u">Summarize this thread and draft a reply</div>
      <div class="bub a">Ana sent the signed contract and asks for the Q1 start date.
        <div style="margin-top:4px" class="act">Proposed reply · 3 sentences · <b>Review</b></div></div>
      <div class="bub a" style="color:#8A8A8E">Sending needs your approval.</div>
      <div class="inp">Ask the assistant…</div></aside>'''

def admin_sidebar(active="Mailboxes"):
    items = ["Domains", "Mailboxes", "Accounts", "Roles", "Audit"]
    nav = "".join(f'<div class="nav{" on" if n == active else ""}"><span class="ic"></span>{n}</div>' for n in items)
    return f'''<aside class="side"><div class="sect" style="margin-top:2px">Workspace</div>
      <div class="nav"><span class="ic"></span>Back to mail</div>
      <div class="sect">Admin</div>{nav}
      <div class="sect">Settings</div><div class="nav"><span class="ic"></span>General</div></aside>'''

# ---------------------------------------------------------------- pages
def page_cover():
    mini = f'''<div class="grid2" style="gap:3mm 4mm">
      <div><div class="tiny" style="margin-bottom:1.2mm;letter-spacing:.08em;text-transform:uppercase;color:#8A8A8E">Mail</div>{mail_board(scale=0.28)}</div>
      <div><div class="tiny" style="margin-bottom:1.2mm;letter-spacing:.08em;text-transform:uppercase;color:#8A8A8E">Admin</div>{admin_board(scale=0.28)}</div>
      <div><div class="tiny" style="margin-bottom:1.2mm;letter-spacing:.08em;text-transform:uppercase;color:#8A8A8E">Calendar</div>{calendar_board(scale=0.28)}</div>
      <div><div class="tiny" style="margin-bottom:1.2mm;letter-spacing:.08em;text-transform:uppercase;color:#8A8A8E">Booking</div>{booking_board(scale=0.28)}</div>
    </div>'''
    return f"""
<section class="page" id="p1">
  <div class="eyebrow">Design review 01 · layout &amp; componente</div>
  <h1>Dino-Mail</h1>
  <p class="lede">Patru suprafețe, un singur sistem. Layout-urile de mai jos sunt desenate la scară
  pe tokenii Astryx (neutral, Figtree, spațiere pe bază de 4px) — ca feedback-ul tău să fie despre
  valori, nu despre impresii.</p>

  <div style="margin-top:7mm">{mini}</div>

  <div class="rule" style="margin-top:7mm"></div>
  <div class="grid4" style="gap:5mm">
    <div><div style="font-size:6.6pt;letter-spacing:.1em;text-transform:uppercase;color:#8A8A8E">Suprafețe</div>
      <div style="font-size:9pt;font-weight:650;margin-top:1.2mm">Mail · Calendar · Booking · Admin</div></div>
    <div><div style="font-size:6.6pt;letter-spacing:.1em;text-transform:uppercase;color:#8A8A8E">Design system</div>
      <div style="font-size:9pt;font-weight:650;margin-top:1.2mm">Astryx 150+ componente · MIT</div></div>
    <div><div style="font-size:6.6pt;letter-spacing:.1em;text-transform:uppercase;color:#8A8A8E">Runtime</div>
      <div style="font-size:9pt;font-weight:650;margin-top:1.2mm">Workers (free) + VPS cu Stalwart</div></div>
    <div><div style="font-size:6.6pt;letter-spacing:.1em;text-transform:uppercase;color:#8A8A8E">Scop review</div>
      <div style="font-size:9pt;font-weight:650;margin-top:1.2mm">spacing · rază · densitate</div></div>
  </div>

  <div class="note" style="margin-top:6mm">
    Fiecare pin albastru de pe paginile următoare are un număr. Spune „pin 3: 12 → 10” sau
    „cardurile prea rotunde” — nu trebuie să descrii zona, o găsim după număr.
  </div>
  {foot(1)}
</section>"""

def page_tokens():
    colors = [
        ("Canvas", "#F2F2F3", "background/body"),
        ("Surface", "#FFFFFF", "background/surface"),
        ("Muted", "#F7F7F8", "background/muted"),
        ("Line", "#E7E7E9", "border/default"),
        ("Ink", "#141414", "text/primary"),
        ("Ink 2", "#5C5C5C", "text/secondary"),
        ("Disabled", "#A3A3A3", "text/disabled"),
        ("Accent", "#141414", "accent"),
        ("Info", "#0074E2", "info"),
        ("Success", "#198100", "success"),
        ("Warning", "#FFCE2F", "warning"),
        ("Error", "#C9303A", "error"),
    ]
    sw = "".join(f'''<div class="swatch"><div class="c" style="background:{h}"></div>
      <div class="m"><b>{n}</b><span>{h}</span><br/><span>--color-{v}</span></div></div>''' for n, h, v in colors)

    typos = [(42, "Display 1", "Booking headline"), (29, "Title 1", "Page titles"),
             (24, "Title 2", "Screen headers"), (20, "Title 3", "Section headers"),
             (17, "Body large", "Reader text"), (14, "Body", "Default UI text"),
             (12, "Caption", "Meta, timestamps")]
    ty = "".join(f'''<div class="typo"><div class="t" style="font-size:{min(s,14)}pt;font-weight:{700 if s>=24 else 500};letter-spacing:-.02em">{label}</div>
      <div class="m">{s}px · {round(s/14*100)}% </div></div>''' for s, label, _ in typos)

    spac = [(2, "0.5"), (4, "1"), (8, "2"), (12, "3"), (16, "4"), (20, "5"), (24, "6"), (32, "8")]
    ruler = "".join(f'<div style="height:{h}px;width:9mm;position:relative"><div style="position:absolute;bottom:0;left:0;right:0;height:{h}px;background:#141414;border-radius:2px"></div></div>'
                    for h, _ in spac)
    labels = "".join(f'<div style="width:9mm;text-align:center;font-size:5.8pt;color:#8A8A8E">{v}</div>' for _, v in spac)

    rads = [("4", 4, "inner"), ("8", 8, "control"), ("12", 12, "panel"), ("16", 16, "card"), ("28", 28, "page")]
    rad = "".join(f'''<div class="r"><i style="border-radius:{r}px"></i><b>{lbl}</b><br/>{r}px</div>''' for lbl, r, _ in rads)

    return f"""
<section class="page" id="p2">
  <div class="eyebrow">01 · Tokens</div>
  <h2>Baza: 12 roluri de culoare, 7 trepte de text, 8 pași de spațiere</h2>
  <p class="lede">Valorile sunt cele din Astryx neutral, cu accent near-black. Dacă vrei altă
  personalitate, schimbăm doar tokenii — nu componentele.</p>
  <div class="rule"></div>

  <h3>Culoare</h3>
  <div class="grid4" style="grid-template-columns:repeat(6,1fr)">{sw}</div>

  <div style="height:4mm"></div>
  <div class="grid2" style="gap:6mm">
    <div>
      <h3>Tipografie · Figtree</h3>
      <div class="typo" style="padding-top:0"><div class="t" style="font-size:9pt;color:#8A8A8E">Scale base 14 · ratio 1.2 · mobile base 16</div><div class="m"></div></div>
      {ty}
    </div>
    <div>
      <h3>Spațiere · 4px base</h3>
      <div class="ruler">{ruler}</div>
      <div style="display:flex">{labels}</div>
      <div class="tiny" style="margin-top:2mm">--spacing-0 … --spacing-12. Toate padding-urile din layout sunt multipli de 4.</div>

      <h3 style="margin-top:6mm">Rază</h3>
      <div class="rad">{rad}</div>
      <div class="tiny" style="margin-top:2mm">Astryx: inner 4 · element 8 · container 16 · page 28.</div>
    </div>
  </div>

  <div class="note" style="margin-top:5mm">
    <b>Ce ne interesează de la tine:</b> e prea mult 16 la carduri? vrei 20? Accentul near-black sau un albastru?
    Figtree sau alt font? Răspunsul se aplică o singură dată, în tokeni, și se propagă peste tot.
  </div>
  {foot(2)}
</section>"""


# ---------------------------------------------------------------- boards (1120 x 700 design space)
SCALE = 688 / 1120

def board(body, w=1120, h=700, scale=SCALE, cls="", pins=()):
    ps = "".join(
        f'<div class="pin" style="left:{int(x*scale)-7}px;top:{int(y*scale)-7}px;'
        f'width:{max(14,int(18*scale))}px;height:{max(14,int(18*scale))}px;'
        f'font-size:{max(8,int(10*scale))}px">{n}</div>' for n, x, y in pins)
    if scale == 1.0:
        return f'<div class="board {cls}" style="width:{w}px;height:{h}px">{body}{ps}</div>'
    return (f'<div style="width:{int(w*scale)}px;height:{int(h*scale)}px;position:relative">'
            f'<div class="board {cls}" style="width:{w}px;height:{h}px;transform:scale({scale});'
            f'transform-origin:top left">{body}</div>{ps}</div>')

def topbar1120():
    return f'''<div class="top" style="height:56px;padding:0 18px;gap:14px">
      {mark(24)}<div class="brand" style="font-size:12px">Dino-Mail</div>
      <div class="pillbtn" style="height:28px;font-size:10px">support@dino-mail.app ▾</div>
      <div class="search" style="height:34px;max-width:420px;font-size:10.5px">⌕ Search mail, people, events
        <span class="spacer"></span><span class="kbd">/</span></div>
      <div class="spacer"></div><div class="pillbtn" style="height:28px">⌘K</div>
      <div class="av a1" style="width:28px;height:28px">AT</div></div>'''

def sidebar1120(active="Inbox", admin=False):
    if admin:
        items = ["Domains", "Mailboxes", "Accounts", "Roles", "Audit"]
        nav = "".join(f'<div class="nav" style="height:34px;font-size:11px"><span class="ic"></span>{n}</div>' for n in items)
        return f'''<aside class="side" style="width:216px;padding:12px">
          <div class="sect" style="margin-top:0">Workspace</div>
          <div class="nav" style="height:34px;font-size:11px"><span class="ic"></span>Back to mail</div>
          <div class="sect">Admin</div>{nav}
          <div class="sect">Settings</div><div class="nav" style="height:34px;font-size:11px"><span class="ic"></span>General</div></aside>'''
    items = [("Inbox", "12"), ("Starred", ""), ("Snoozed", ""), ("Sent", ""), ("Drafts", "3"),
             ("Archive", ""), ("Spam", "2"), ("Trash", "")]
    nav = "".join(f'<div class="nav{" on" if n == active else ""}" style="height:34px;font-size:11px">'
                  f'<span class="ic"></span>{n}{f"<span class=cnt>{c}</span>" if c else ""}</div>' for n, c in items)
    return f'''<aside class="side" style="width:216px;padding:12px">
      <div class="comp" style="height:36px;font-size:11.5px">✎ Compose</div>{nav}
      <div class="sect">Labels</div>
      <div class="nav" style="height:30px;font-size:10.5px"><span class="ic"></span>Work</div>
      <div class="nav" style="height:30px;font-size:10.5px"><span class="ic"></span>Clients</div>
      <div class="nav" style="height:30px;font-size:10.5px"><span class="ic"></span>Newsletters</div></aside>'''

def mail_rows1120():
    rows = [
        ("a1", "AC", "Acme Studio", "Contract renewal — Q1", "Ana sent the signed copy and asks…", "10:24", True),
        ("a2", "MK", "Maya Kern", "Re: booking link for Thursday", "Thursday 14:30 works. I moved the…", "09:58", False),
        ("a3", "GH", "GitHub", "[dino-mail] PR #42 merged", "feat: role-gated admin routes", "09:12", True),
        ("a4", "ST", "Stripe", "Payment received", "€49.00 from Acme Studio", "Yesterday", False),
        ("a1", "NL", "Notion", "What changed in your workspace", "3 pages edited · 2 comments", "Yesterday", False),
        ("a2", "AN", "Ana Pop", "Invoice #2026-018", "Attached the PDF, due in 14 days.", "Mon", False),
        ("a3", "SL", "Slack", "3 unread in #design", "Maya: pushed the new spacing tokens", "Mon", False),
    ]
    out = []
    for cls, init, who, subj, prev, tm, unread in rows:
        out.append(f'''<div class="mrow{" unread" if unread else ""}{" sel" if who=="Acme Studio" else ""}"
          style="height:68px;padding:11px 14px;gap:11px">
          <div class="av {cls}" style="width:30px;height:30px;font-size:10px">{init}</div>
          <div class="meta"><div class="who" style="font-size:11px"><span>{who}</span><span class="tm" style="font-size:9px">{tm}</span></div>
          <div class="subj" style="font-size:11px;margin-top:2px">{subj}</div>
          <div class="prev" style="font-size:9.5px;margin-top:2px">{prev}</div></div>
          {'<span class="dot"></span>' if unread else ''}</div>''')
    return "".join(out)

def reader1120():
    return f'''<main class="reader" style="padding:20px 26px;gap:12px">
      <div class="rtool"><span class="toolsq">↩</span><span class="toolsq">↪</span><span class="toolsq">🗄</span>
        <span class="toolsq">⋯</span><div class="spacer"></div><span class="pillbtn">Reply</span>
        <span class="pillbtn" style="background:#141414;color:#fff;border-color:#141414">Forward</span></div>
      <div class="rsubj" style="font-size:17px">Contract renewal — Q1</div>
      <div class="rmeta" style="font-size:10px"><div class="av a1" style="width:24px;height:24px">AC</div>
        <b style="color:#141414">Acme Studio</b> &lt;ana@acme.studio&gt; · to me · 10:24</div>
      <div style="height:1px;background:#F0F0F1"></div>
      <div class="line" style="width:96%"></div><div class="line" style="width:92%"></div>
      <div class="line" style="width:97%"></div><div class="line" style="width:74%"></div>
      <div style="height:8px"></div>
      <div class="line s" style="width:88%"></div><div class="line s" style="width:94%"></div>
      <div class="line s" style="width:62%"></div>
      <div style="height:12px"></div>
      <div style="border:1px solid #E7E7E9;border-radius:10px;padding:10px;display:flex;gap:10px;align-items:center">
        <div style="width:28px;height:32px;border-radius:5px;background:#F0F0F1"></div>
        <div><div style="font-size:10px;font-weight:600">contract-2026.pdf</div>
        <div style="font-size:9px;color:#8A8A8E">248 KB · PDF</div></div>
        <div class="spacer"></div><span class="pillbtn">Open</span></div>
    </main>'''

def agent1120():
    return f'''<aside class="agent" style="width:260px;padding:14px;gap:9px">
      <div class="h" style="font-size:10.5px"><span>Assistant</span><span style="color:#8A8A8E;font-weight:500">support@</span></div>
      <div class="bub u" style="font-size:10px">Summarize this thread and draft a reply</div>
      <div class="bub a" style="font-size:10px">Ana sent the signed contract and asks for the Q1 start date.
        <div class="act" style="margin-top:5px">Proposed reply · 3 sentences · Review</div></div>
      <div class="bub a" style="font-size:10px;color:#8A8A8E">Sending needs your approval.</div>
      <div class="inp" style="height:30px;font-size:10px">Ask the assistant…</div></aside>'''

def mail_board(scale=SCALE, pins=()):
    body = topbar1120()
    body += '<div class="shell" style="grid-template-columns:216px 320px 1fr;height:calc(100% - 56px)">'
    body += sidebar1120()
    body += f'''<section class="list" style="width:320px"><div class="lhead" style="height:48px;padding:0 14px">
      <div class="ltitle" style="font-size:12px">Inbox</div><span class="badge neutral">12</span>
      <div class="spacer"></div><span class="pillbtn">Filter ▾</span></div>{mail_rows1120()}</section>'''
    body += f'<div style="display:grid;grid-template-columns:1fr 260px;min-width:0">{reader1120()}{agent1120()}</div></div>'
    return board(body, pins=pins, scale=scale)

def admin_board(scale=SCALE, pins=()):
    rows = [("support@dino-mail.app", "Support", "admin", "Active"),
            ("hello@dino-mail.app", "Hello", "member", "Active"),
            ("ana@acme.studio", "Acme", "member", "Pending"),
            ("billing@dino-mail.app", "Billing", "viewer", "Active"),
            ("team@dino-mail.app", "Team", "member", "Active")]
    trs = "".join(f'''<tr><td class="nm">{a}</td><td>{b}</td>
      <td><span class="badge {'neutral' if r in ('admin','member') else 'warn'}">{r}</span></td>
      <td><span class="badge {'success' if s=='Active' else 'warn'}">{s}</span></td>
      <td style="text-align:right"><span class="pillbtn">⋯</span></td></tr>''' for a, b, r, s in rows)
    body = topbar1120() + '<div class="shell" style="grid-template-columns:216px 1fr;height:calc(100% - 56px)">'
    body += sidebar1120(admin=True)
    body += f'''<main style="padding:20px 24px;min-width:0">
      <div style="display:flex;align-items:center;gap:10px">
        <div style="font-size:19px;font-weight:700;letter-spacing:-.02em">Mailboxes</div><span class="badge neutral">5</span>
        <div class="spacer"></div><span class="pillbtn">Export</span><span class="btn primary sm" style="height:30px;font-size:10px">+ New mailbox</span></div>
      <div style="display:flex;gap:6px;margin:14px 0"><span class="tag on">All</span><span class="tag">Personal</span>
        <span class="tag">Shared</span><span class="tag">Disabled</span></div>
      <div style="display:grid;grid-template-columns:1fr 300px;gap:16px">
        <div>
          <div style="border:1px solid #E7E7E9;border-radius:10px;overflow:hidden">
            <table class="tbl"><thead><tr><th>Address</th><th>Owner</th><th>Role</th><th>Status</th><th></th></tr></thead>
            <tbody>{trs}</tbody></table></div>
          <div style="display:flex;gap:8px;margin-top:12px;align-items:center">
            <div class="tiny">Rows 56 · table radius 10 · header 8px uppercase</div><div class="spacer"></div>
            <span class="pillbtn">1–5 of 5</span></div>
        </div>
        <aside style="border:1px solid #E7E7E9;border-radius:10px;padding:14px;height:max-content">
          <div style="display:flex;align-items:center;gap:8px"><div class="av a1" style="width:28px;height:28px">S</div>
            <div><div style="font-size:11px;font-weight:650">support@</div><div class="tiny">Shared mailbox</div></div></div>
          <div style="display:flex;gap:6px;margin-top:10px"><span class="badge success">Active</span><span class="badge neutral">DKIM ok</span></div>
          <div style="height:1px;background:#F0F0F1;margin:12px 0"></div>
          <div class="tiny" style="font-weight:650;color:#3D3D3D;margin-bottom:6px">Access</div>
          <div style="display:flex;justify-content:space-between;font-size:10px;margin-bottom:6px"><span>Ana Pop</span><span class="tiny">full_access</span></div>
          <div style="display:flex;justify-content:space-between;font-size:10px;margin-bottom:6px"><span>Maya Kern</span><span class="tiny">send_as</span></div>
          <div style="display:flex;justify-content:space-between;font-size:10px"><span>+ Add person</span><span class="tiny">⌘</span></div>
          <div style="height:1px;background:#F0F0F1;margin:12px 0"></div>
          <div class="tiny" style="font-weight:650;color:#3D3D3D;margin-bottom:6px">Aliases</div>
          <div style="display:flex;flex-wrap:wrap;gap:4px"><span class="tag">help@</span><span class="tag">sales@</span><span class="tag">+</span></div>
          <div style="display:flex;gap:6px;margin-top:14px"><span class="btn secondary sm" style="flex:1;justify-content:center">Disable</span>
            <span class="btn danger sm" style="flex:1;justify-content:center">Delete</span></div>
        </aside>
      </div></main></div>'''
    return board(body, pins=pins, scale=scale)

def calendar_board(scale=SCALE, pins=()):
    days = ["Mon 30", "Tue 1", "Wed 2", "Thu 3", "Fri 4", "Sat 5", "Sun 6"]
    cells = []
    for i in range(35):
        # December 2026 starts on Tuesday: index 0 is Nov 30, index 1 is Dec 1.
        day = "30" if i == 0 else (str(i) if i <= 31 else "")
        muted = ' style="color:#C4C4C9"' if (i == 0 or i > 31) else ""
        today = " today" if i == 11 else ""
        ev = ""
        if i in (3, 10, 17, 24):
            ev = '<div class="ev" style="height:18px;font-size:8px">14:30 · Booking</div>'
        if i in (5, 12, 19):
            ev = '<div class="ev g" style="height:18px;font-size:8px">10:00 · Standup</div>'
        if i in (7, 14):
            ev = '<div class="ev w" style="height:18px;font-size:8px">All day · Travel</div>'
        cells.append(f'<div class="cell{today}" style="padding:6px 7px;font-size:9px"><div class="d"{muted}>{day}</div>{ev}</div>')
    body = topbar1120() + '<div class="shell" style="grid-template-columns:216px 1fr;height:calc(100% - 56px)">'
    body += sidebar1120(admin=True)
    body += f'''<main style="display:flex;flex-direction:column;min-width:0">
      <div style="height:50px;display:flex;align-items:center;gap:8px;padding:0 18px;border-bottom:1px solid #E7E7E9">
        <span class="pillbtn">‹</span><span class="pillbtn">Today</span><span class="pillbtn">›</span>
        <div style="font-size:13px;font-weight:650;margin-left:6px">December 2026</div><div class="spacer"></div>
        <span class="tag on">Month</span><span class="tag">Week</span><span class="tag">Day</span>
        <span class="btn primary sm" style="height:30px;font-size:10px">+ Event</span></div>
      <div style="display:flex;border-bottom:1px solid #E7E7E9">
        {''.join(f'<div style="flex:1;padding:7px 9px;font-size:9px;color:#8A8A8E;font-weight:600">{d}</div>' for d in days)}</div>
      <div style="flex:1;min-height:0"><div class="cal">{''.join(cells)}</div></div></main></div>'''
    return board(body, pins=pins, scale=scale)

def booking_board(scale=SCALE, pins=(), mobile=False, h=700):
    if mobile:
        body = f'''<div style="padding:18px">
          <div style="display:flex;gap:8px;align-items:center">{mark(18)}
            <div style="font-size:11px;font-weight:700">Dino-Mail</div></div>
          <div style="font-size:16px;font-weight:700;margin-top:16px;letter-spacing:-.02em;line-height:1.2">Book a call with Adrian</div>
          <div style="font-size:10px;color:#8A8A8E;margin-top:4px">30 min · Google Meet</div>
          <div style="display:flex;gap:5px;margin-top:14px">{''.join(f'<div class="slot{" on" if i==2 else ""}" style="height:34px;flex:1;font-size:9px">{d}</div>' for i,d in enumerate(["M","T","W","T","F"]))}</div>
          <div class="stack" style="margin-top:10px;gap:7px">{''.join(f'<div class="slot{" on" if i==1 else ""}" style="height:36px;font-size:10px">{t}</div>' for i,t in enumerate(["09:00","10:30","14:00","16:30"]))}</div>
          <div class="btn primary" style="width:100%;justify-content:center;margin-top:12px;height:38px;font-size:11px">Confirm · Thu 11, 14:00</div>
          <div style="font-size:9px;color:#8A8A8E;margin-top:8px;text-align:center">Europe/Bucharest</div></div>'''
        return board(body, w=390, h=844, scale=0.56, cls="tight", pins=())

    slots = "".join(f'<div class="slot{" on" if i==4 else ""}{" off" if i in (0,1) else ""}" style="height:38px;font-size:10px">{t}</div>'
                    for i, t in enumerate(["09:00","09:30","10:00","10:30","11:00","11:30","13:00","13:30",
                                           "14:00","14:30","15:00","15:30"]))
    body = f'''<div style="padding:34px 48px">
      <div style="display:flex;gap:10px;align-items:center">{mark(22)}
        <div style="font-size:12px;font-weight:700">Dino-Mail</div><div class="spacer"></div>
        <div style="font-size:10px;color:#8A8A8E">Powered by Dino-Mail</div></div>
      <div style="display:grid;grid-template-columns:1fr 1.05fr;gap:44px;margin-top:32px;max-width:860px">
        <div>
          <div style="font-size:30px;font-weight:700;letter-spacing:-.03em;line-height:1.08">Book a call with Adrian</div>
          <div style="font-size:12px;color:#5C5C5C;margin-top:10px">30 min · Google Meet · Europe/Bucharest</div>
          <div style="height:1px;background:#F0F0F1;margin:20px 0"></div>
          <div style="font-size:10px;color:#8A8A8E;font-weight:600;letter-spacing:.06em;text-transform:uppercase">Pick a day</div>
          <div style="display:flex;gap:6px;margin-top:8px">{''.join(f'<div class="slot{" on" if i==3 else ""}" style="flex:1;height:52px"><div style="text-align:center;line-height:1.15"><div style="font-size:9px;color:#8A8A8E">Dec</div><b style="font-size:13px">{d}</b></div></div>' for i,d in enumerate([9,10,11,12,13]))}</div>
          <div style="font-size:10px;color:#8A8A8E;font-weight:600;letter-spacing:.06em;text-transform:uppercase;margin-top:24px">What you get</div>
          <ul style="margin:8px 0 0;padding-left:16px;font-size:11px;color:#5C5C5C;line-height:1.75">
            <li>30-minute intro call</li><li>Calendar invite + reminder</li><li>Reschedule link in the email</li></ul>
        </div>
        <div style="border:1px solid #E7E7E9;border-radius:12px;padding:18px;align-self:start">
          <div style="font-size:12px;font-weight:650;margin-bottom:12px">Thursday, 11 December</div>
          <div class="slots" style="gap:8px">{slots}</div>
          <div class="btn primary" style="width:100%;justify-content:center;margin-top:14px;height:40px;font-size:11.5px">Confirm · Thu 11, 14:00</div>
          <div style="font-size:9.5px;color:#8A8A8E;text-align:center;margin-top:8px">Free cancellation up to 24h</div>
        </div>
      </div></div>'''
    return board(body, pins=pins, scale=scale, h=h)

# ---------------------------------------------------------------- pages
def mail_page():
    b = mail_board(pins=[(1, 108, 610), (2, 560, 28), (3, 400, 640), (4, 720, 640), (5, 1010, 610), (6, 1060, 680)])
    return f"""
<section class="page" id="p3">
  <div class="eyebrow">02 · Mail</div>
  <h2>Trei coloane, un agent, zero cromă</h2>
  <p class="lede">Sidebar 216, listă 320, reader fluid, agent 260. Conținutul respiră pe 4px;
  singurul accent de culoare din ecran este selecția și statusul.</p>
  <div class="rule"></div>
  <div class="wrap">{b}</div>
  {legend([
    ("SideNav", "216px", "Item 34px, padding 12, gap 2, rază 8; Compose 36px."),
    ("TopNav", "56px", "Padding 18, gap 14; search max 420, înălțime 34."),
    ("Listă", "320px", "Row 68px, padding 11/14, avatar 30, gap 11; separatoare 1px."),
    ("Reader", "20/26", "Titlu 17, meta 10, line-height 1.55; text max 640."),
    ("Agent", "260px", "Fundal #FAFBFF, bordură dashed; bule 10, input 30."),
    ("Rază", "8 / 10 / 14", "Controale 8, carduri 10, fereastra 14; modale 16."),
  ])}
  <div class="grid3" style="margin-top:4mm">
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3.2mm">
      <div class="tiny" style="font-weight:700;color:#3D3D3D">Compose</div>
      <div class="tiny" style="margin-top:1.2mm">Overlay 520×420, nu pagină. Draftul supraviețuiește navigării.</div></div>
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3.2mm">
      <div class="tiny" style="font-weight:700;color:#3D3D3D">Selecție</div>
      <div class="tiny" style="margin-top:1.2mm">Bulk bar apare doar când selectezi; acțiunile se aplică pe thread.</div></div>
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3.2mm">
      <div class="tiny" style="font-weight:700;color:#3D3D3D">Stare goală</div>
      <div class="tiny" style="margin-top:1.2mm">Icon + titlu + o acțiune. Fără ilustrații mari.</div></div>
  </div>
  <div class="step" style="margin-top:4mm">
    <div class="bx"><b>Sidebar</b><span>alege folderul</span></div><div class="ar">→</div>
    <div class="bx"><b>Listă</b><span>rămâne montată</span></div><div class="ar">→</div>
    <div class="bx"><b>Reader</b><span>deschide firul</span></div><div class="ar">→</div>
    <div class="bx"><b>Compose</b><span>overlay, nu pagină</span></div><div class="ar">→</div>
    <div class="bx"><b>Sent</b><span>confirmă și închide</span></div>
  </div>
  <div class="note" style="margin-top:3mm"><b>De decis:</b> lista 320 sau 360? row 68 sau 76 (mai aerisit)?
  agentul mereu vizibil sau toggle? selecția — albastru sau gri cald?</div>
  {foot(3)}
</section>"""

def admin_page():
    b = admin_board(pins=[(1, 108, 600), (2, 620, 96), (3, 380, 150), (4, 700, 600), (5, 1040, 250)])
    return f"""
<section class="page" id="p4">
  <div class="eyebrow">03 · Admin</div>
  <h2>Un tabel, un buton, nicio statistică</h2>
  <p class="lede">Admin-ul e o listă de obiecte cu acțiuni, nu un dashboard. Rolurile se văd ca badge
  și se schimbă dintr-un singur loc; cine nu are rol nu vede intrarea în Admin.</p>
  <div class="rule"></div>
  <div class="wrap">{b}</div>
  {legend([
    ("SideNav admin", "216px", "Aceeași lățime ca în Mail — shell-ul nu sare la navigare."),
    ("Page header", "19/700", "Titlu 19, badge count, acțiuni la dreapta; înălțime 40."),
    ("Tabs", "tag 22", "Filtre ca chip-uri, gap 6; nu tab-uri clasice."),
    ("Tabel", "row 56", "Header 8px uppercase, border 1px, rază 10 pe container."),
    ("Acțiuni rând", "⋯ 24", "Un meniu contextual; fără iconițe împrăștiate."),
  ])}
  <div class="note" style="margin-top:3mm"><b>Roluri:</b> owner / admin / member / viewer. Doar owner și admin
  văd intrarea; viewerul vede tabelul fără butoane. Permisiunile pe mailbox stau în Stalwart, ca IMAP-ul să nu le ocolească.</div>
  {foot(4)}
</section>"""

def calendar_page():
    b = calendar_board(pins=[(1, 980, 80), (2, 760, 600), (3, 300, 360), (4, 108, 600)])
    return f"""
<section class="page" id="p5">
  <div class="eyebrow">04 · Calendar</div>
  <h2>Grid-ul e produsul; restul e crom</h2>
  <p class="lede">Luna e o grilă de 7 coloane cu înălțime egală. Evenimentele sunt pastile de 18px,
  colorate pe tip — nu pe calendar. Booking-ul scrie direct în același calendar.</p>
  <div class="rule"></div>
  <div class="wrap">{b}</div>
  {legend([
    ("Toolbar", "50px", "Navigare + azi + titlu + segmented Month/Week/Day + CTA."),
    ("Grid", "7 × 1fr", "Celule egale; border 1px #F0F0F1; înălțime minimă ~88."),
    ("Event chip", "18px / r5", "Text 8, padding 0/4, o linie, ellipsis."),
    ("Sidebar", "216px", "Calendar e suprafață de produs, nu de admin — nav comun."),
  ])}
  <div class="note" style="margin-top:3mm"><b>De decis:</b> culoare pe tip (booking / intern / personal)
  sau pe calendar? Ziua de azi — cerc negru sau doar bold? Weekend mai îngust?</div>
  {foot(5)}
</section>"""

def booking_page():
    body = booking_board(pins=[(1, 60, 150), (2, 1000, 300), (3, 1000, 390), (4, 1010, 60)], h=420)
    return f"""
<section class="page" id="p6">
  <div class="eyebrow">05 · Booking</div>
  <h2>O pagină publică, fără chrome de aplicație</h2>
  <p class="lede">Booking-ul e singura suprafață văzută de un străin. Fără sidebar, fără topbar,
  fără cont: brand, disponibilitate, confirmare. Mobilul e cazul principal, nu o adaptare.</p>
  <div class="rule"></div>
  <div>{body}</div>
  <div style="display:grid;grid-template-columns:240px 1fr;gap:6mm;margin-top:4mm;align-items:start">
    <div>{booking_board(mobile=True)}<div class="tiny" style="text-align:center;margin-top:1mm">390 × 844</div></div>
    <div>
      <div class="step" style="margin-bottom:2.5mm"><div class="bx" style="max-width:42mm"><b>1 · Slot</b><span>vizitatorul alege ziua și ora</span></div>
        <div class="ar">→</div><div class="bx" style="max-width:42mm"><b>2 · Date</b><span>nume + email, fără cont</span></div>
        <div class="ar">→</div><div class="bx" style="max-width:42mm"><b>3 · Confirmare</b><span>.ics + link de reprogramare</span></div></div>
      <div class="grid3" style="gap:3mm">
        <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
          <div class="tiny" style="font-weight:700;color:#3D3D3D">Slot ocupat</div>
          <div class="tiny" style="margin-top:1mm">Dispare în timp real; fără double booking.</div></div>
        <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
          <div class="tiny" style="font-weight:700;color:#3D3D3D">Reminder</div>
          <div class="tiny" style="margin-top:1mm">Email cu 24h înainte, același .ics actualizat.</div></div>
        <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
          <div class="tiny" style="font-weight:700;color:#3D3D3D">Reschedule</div>
          <div class="tiny" style="margin-top:1mm">Link semnat, valabil până la ora întâlnirii.</div></div>
      </div>
    </div>
  </div>
  {legend([
    ("Hero", "34/48", "Brand + titlu 30; conținut max 860; fără imagini mari."),
    ("Slot grid", "4 col", "Slot 38, gap 8, rază 8; selectat = negru plin."),
    ("Confirmare", "40px", "Full-width pe card; textul include ziua și ora."),
    ("Brand", "dreapta sus", "„Powered by” discret; fără topbar de aplicație."),
  ])}
  <div class="note" style="margin-top:3mm"><b>De decis:</b> fusul vizitatorului sau al gazdei? Sloturile
  indisponibile se ascund sau se estompează? Confirmarea cere nume + email sau doar email?</div>
  {foot(6)}
</section>"""

def components_a():
    return f"""
<section class="page" id="p7">
  <div class="eyebrow">06 · Componente · controale</div>
  <h2>Butoane, câmpuri, selecție</h2>
  <div class="rule"></div>
  <div class="grid2">
    <div class="sheet"><div class="cap">Buttons · 32 / 40 / 26</div>
      <div class="rowset"><span class="btn primary">Primary</span><span class="btn secondary">Secondary</span>
        <span class="btn ghost">Ghost</span><span class="btn danger">Delete</span><span class="btn disabled">Disabled</span></div>
      <div class="rowset" style="margin-top:10px"><span class="btn primary lg">Large 40</span>
        <span class="btn primary">Default 32</span><span class="btn primary sm">Small 26</span></div>
      <div class="rowset" style="margin-top:10px"><span class="btn primary">+ New mailbox</span>
        <span class="btn secondary">Cancel</span><span class="btn ghost">Learn more →</span></div>
    </div>
    <div class="sheet"><div class="cap">Inputs · 36px</div>
      <div class="stack">
        <div><span class="lbl">Mailbox address</span><div class="inp">ana@</div><div class="help">local-part + domeniu</div></div>
        <div><span class="lbl">Search</span><div class="inp focus">⌕ contract</div></div>
        <div><span class="lbl">Error</span><div class="inp err">ana@acme</div><div class="help" style="color:#A61E27">Domeniul nu e verificat</div></div>
      </div>
    </div>
    <div class="sheet"><div class="cap">Selection</div>
      <div class="rowset"><span class="check">✓</span><span class="check off"></span><span class="tag">Label</span>
        <span class="tag on">Selected</span></div>
      <div class="rowset" style="margin-top:10px">
        <div style="display:flex;gap:8px;align-items:center"><span class="switch"></span><span class="tiny">On</span></div>
        <div style="display:flex;gap:8px;align-items:center"><span class="switch off"></span><span class="tiny">Off</span></div>
      </div>
      <div class="rowset" style="margin-top:10px"><span class="kbd">⌘</span><span class="kbd">K</span>
        <span class="kbd">/</span><span class="kbd">R</span></div>
    </div>
    <div class="sheet"><div class="cap">Badges &amp; avatars</div>
      <div class="rowset"><span class="badge neutral">Neutral</span><span class="badge info">Info</span>
        <span class="badge success">Active</span><span class="badge warn">Pending</span><span class="badge err">Failed</span></div>
      <div class="rowset" style="margin-top:10px">
        <span class="av" style="width:24px;height:24px">AC</span><span class="av a2" style="width:28px;height:28px">MK</span>
        <span class="av a3" style="width:32px;height:32px">GH</span><span class="av a4" style="width:36px;height:36px">ST</span>
        <span class="av" style="width:28px;height:28px;font-size:8px">+3</span></div>
    </div>
    <div class="sheet"><div class="cap">Segmented &amp; tabs</div>
      <div class="rowset"><span class="tag on">Month</span><span class="tag">Week</span><span class="tag">Day</span></div>
      <div class="rowset" style="margin-top:10px"><span class="tag on">All</span><span class="tag">Personal</span>
        <span class="tag">Shared</span><span class="tag">Disabled</span></div>
    </div>
    <div class="sheet" style="grid-column:1/-1"><div class="cap">Table &amp; pagination</div>
      <div style="border:1px solid #E7E7E9;border-radius:10px;overflow:hidden">
        <table class="tbl"><thead><tr><th>Address</th><th>Owner</th><th>Role</th><th>Status</th><th></th></tr></thead>
        <tbody>
          <tr><td class="nm">support@dino-mail.app</td><td>Support</td><td><span class="badge neutral">admin</span></td><td><span class="badge success">Active</span></td><td style="text-align:right"><span class="pillbtn">⋯</span></td></tr>
          <tr><td class="nm">ana@acme.studio</td><td>Acme</td><td><span class="badge neutral">member</span></td><td><span class="badge warn">Pending</span></td><td style="text-align:right"><span class="pillbtn">⋯</span></td></tr>
        </tbody></table></div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px">
        <div class="tiny">Header 8px uppercase · row 56 · border 1px · rază 10</div><span class="pillbtn">1–5 of 5</span></div>
    </div>
    <div class="sheet"><div class="cap">Density</div>
      <div class="tiny">Row 56 (tabele) · 68 (mail) · 76 (relaxat).<br/>
      Padding card 16 · gap 8 · gap secțiuni 24.<br/>Aceleași valori în toate cele 4 suprafețe.</div>
    </div>
  </div>
  {foot(7)}
</section>"""

def components_b():
    return f"""
<section class="page" id="p8">
  <div class="eyebrow">07 · Componente · conținut</div>
  <h2>Rânduri, dialoguri, stări, agent</h2>
  <div class="rule"></div>
  <div class="grid2">
    <div class="sheet"><div class="cap">Mail row · 68px</div>
      <div class="mrow unread" style="border-bottom:1px solid #F2F2F3;height:68px">
        <div class="av a1" style="width:30px;height:30px">AC</div>
        <div class="meta"><div class="who"><span>Acme Studio</span><span class="tm">10:24</span></div>
          <div class="subj">Contract renewal — Q1</div><div class="prev">Ana sent the signed copy…</div></div>
        <span class="dot"></span></div>
      <div class="mrow" style="border-bottom:1px solid #F2F2F3;height:68px">
        <div class="av a2" style="width:30px;height:30px">MK</div>
        <div class="meta"><div class="who"><span>Maya Kern</span><span class="tm">09:58</span></div>
          <div class="subj">Re: booking link for Thursday</div><div class="prev">Thursday 14:30 works…</div></div></div>
      <div class="mrow sel" style="height:68px">
        <div class="av a3" style="width:30px;height:30px">GH</div>
        <div class="meta"><div class="who"><span>GitHub</span><span class="tm">09:12</span></div>
          <div class="subj">[dino-mail] PR #42 merged</div><div class="prev">feat: role-gated admin…</div></div></div>
    </div>
    <div class="sheet"><div class="cap">Dialog · 520px · r16</div>
      <div style="border:1px solid #E7E7E9;border-radius:16px;width:100%;max-width:520px;box-shadow:0 12px 32px rgba(0,0,0,.10);overflow:hidden">
        <div style="padding:16px 18px 12px"><div style="font-size:13px;font-weight:700">New mailbox</div>
          <div class="tiny" style="margin-top:3px">Creează o adresă pe un domeniu verificat.</div></div>
        <div style="padding:0 18px 14px" class="stack">
          <div><span class="lbl">Address</span><div class="inp">ana@acme.studio</div></div>
          <div><span class="lbl">Owner</span><div class="inp">Ana Pop ▾</div></div>
        </div>
        <div style="padding:12px 18px;border-top:1px solid #F0F0F1;display:flex;gap:8px;justify-content:flex-end">
          <span class="btn secondary sm">Cancel</span><span class="btn primary sm">Create</span></div>
      </div>
    </div>
    <div class="sheet"><div class="cap">Empty state</div>
      <div style="text-align:center;padding:18px 10px">
        <div style="width:36px;height:36px;border-radius:10px;border:1px solid #E7E7E9;margin:0 auto 8px;display:grid;place-items:center;color:#8A8A8E">✉</div>
        <div style="font-size:11px;font-weight:650">No messages here</div>
        <div class="tiny" style="margin-top:3px">Când un mesaj ajunge în acest folder, apare aici.</div>
        <span class="btn secondary sm" style="margin-top:8px">Refresh</span></div>
    </div>
    <div class="sheet"><div class="cap">Agent</div>
      <div class="stack">
        <div class="bub u" style="align-self:flex-start;background:#E8EFFE;color:#1E3A8A">Draft a reply to Ana</div>
        <div class="bub a" style="background:#fff;border:1px solid #DCE6FA">Draft ready — 3 sentences, no attachments.
          <div class="act" style="color:#1D4ED8;font-weight:600;margin-top:3px">Review before sending</div></div>
        <div style="display:flex;gap:6px"><span class="btn primary sm">Approve</span><span class="btn secondary sm">Edit</span></div>
      </div>
    </div>
    <div class="sheet"><div class="cap">Toast / banner</div>
      <div style="border:1px solid #E7E7E9;border-radius:10px;padding:9px 11px;display:flex;gap:8px;align-items:center">
        <span class="badge success">✓</span><div style="font-size:10px">Mailbox created — DNS still verifying.</div>
        <div class="spacer"></div><span class="tiny">Undo</span></div>
      <div style="border-left:2px solid #FFCE2F;background:#FFFBF0;padding:8px 10px;margin-top:8px;font-size:9.5px;border-radius:0 8px 8px 0">
        Domain acme.studio is not verified. Mail delivery may fail.</div>
    </div>
    <div class="sheet"><div class="cap">Command palette</div>
      <div style="border:1px solid #E7E7E9;border-radius:12px;overflow:hidden">
        <div class="inp" style="border:0;border-bottom:1px solid #F0F0F1;border-radius:0">⌕ new</div>
        <div style="padding:6px">
          <div class="nav on" style="font-size:10px"><span class="ic"></span>New mailbox<span class="cnt">⌘N</span></div>
          <div class="nav" style="font-size:10px"><span class="ic"></span>New event<span class="cnt">E</span></div>
          <div class="nav" style="font-size:10px"><span class="ic"></span>New booking link</div>
        </div></div>
    </div>
  </div>
  {foot(8)}
</section>"""

def mobile_page():
    listm = f'''<div style="height:100%;display:flex;flex-direction:column">
      <div style="height:50px;display:flex;align-items:center;gap:9px;padding:0 14px;border-bottom:1px solid #E7E7E9">
        <span style="font-size:14px">☰</span><div style="font-size:13px;font-weight:700">Inbox</div>
        <div class="spacer"></div><span class="av a1" style="width:24px;height:24px;font-size:8px">AT</span></div>
      <div class="search" style="margin:10px 14px;max-width:none;height:36px;flex:none;font-size:11px">⌕ Search</div>
      <div style="flex:1;overflow:hidden">
        {''.join(f"""<div class="mrow{" unread" if i in (0,2) else ""}" style="padding:12px 14px;gap:10px;height:80px">
          <div class="av a{i%4+1}" style="width:26px;height:26px;font-size:8px">{n[:2]}</div>
          <div class="meta"><div class="who" style="font-size:11px"><span>{n}</span><span class="tm" style="font-size:9px">{t}</span></div>
          <div class="subj" style="font-size:11px">{s}</div><div class="prev" style="font-size:9.5px">{p}</div></div></div>"""
          for i,(n,t,s,p) in enumerate([("Acme","10:24","Contract renewal","Ana sent the signed…"),
            ("Maya","09:58","Re: booking link","Thursday 14:30 works…"),("GitHub","09:12","PR #42 merged","feat: role-gated…"),
            ("Stripe","Yest","Payment received","€49.00 from Acme"),("Notion","Yest","Workspace changes","3 pages edited"),
            ("Linear","Mon","Issue MMX-142","Admin roles · assigned to you"),("Vercel","Mon","Deploy ready","Production · 2m ago"),
            ("Figma","Sun","Comment in Design","Maya mentioned you")]))}
      </div>
      <div style="height:50px;border-top:1px solid #E7E7E9;display:flex;align-items:center;justify-content:space-around;font-size:9px;color:#8A8A8E">
        <span style="color:#141414;font-weight:700">Mail</span><span>Calendar</span><span>Booking</span><span>Admin</span></div></div>'''
    readerm = f'''<div style="height:100%;display:flex;flex-direction:column">
      <div style="height:48px;display:flex;align-items:center;gap:8px;padding:0 14px;border-bottom:1px solid #E7E7E9">
        <span style="font-size:12px">‹</span><span style="font-size:12px">Inbox</span><div class="spacer"></div><span style="font-size:12px">⋯</span></div>
      <div style="padding:14px">
        <div style="font-size:14px;font-weight:700;line-height:1.25">Contract renewal — Q1</div>
        <div class="rmeta" style="margin-top:7px"><div class="av a1" style="width:22px;height:22px;font-size:8px">AC</div><span style="font-size:8.5px">Acme Studio · 10:24</span></div>
        <div style="height:1px;background:#F0F0F1;margin:9px 0"></div>
        <div class="line" style="width:96%"></div><div class="line" style="width:88%"></div><div class="line" style="width:93%"></div>
        <div style="height:7px"></div><div class="line s" style="width:84%"></div><div class="line s" style="width:90%"></div>
        <div style="height:12px"></div>
        <div style="border:1px solid #E7E7E9;border-radius:8px;padding:8px;font-size:9px">📎 contract-2026.pdf · 248 KB</div>
      </div>
      <div style="margin-top:auto;padding:12px 14px;border-top:1px solid #F0F0F1;display:flex;gap:8px">
        <span class="btn secondary sm" style="flex:1;justify-content:center">↩ Reply</span>
        <span class="btn primary sm" style="flex:1;justify-content:center">Forward</span></div></div>'''
    bookm = f'''<div style="padding:18px">
      <div style="display:flex;gap:7px;align-items:center">{mark(18)}
        <div style="font-size:10px;font-weight:700">Dino-Mail</div></div>
      <div style="font-size:16px;font-weight:700;margin-top:14px;line-height:1.2">Book a call with Adrian</div>
      <div style="font-size:9px;color:#8A8A8E;margin-top:3px">30 min · Google Meet</div>
      <div style="display:flex;gap:5px;margin-top:12px">{''.join(f'<div class="slot{" on" if i==2 else ""}" style="height:30px;flex:1;font-size:8px">{d}</div>' for i,d in enumerate(["M","T","W","T","F"]))}</div>
      <div class="stack" style="margin-top:9px;gap:7px">{''.join(f'<div class="slot{" on" if i==1 else ""}" style="height:32px;font-size:9px">{t}</div>' for i,t in enumerate(["09:00","10:30","14:00","16:30"]))}</div>
      <div class="btn primary" style="width:100%;justify-content:center;margin-top:12px;height:34px;font-size:10px">Confirm · Thu 11, 14:00</div>
      <div style="font-size:8px;color:#8A8A8E;margin-top:7px;text-align:center">Europe/Bucharest</div>
      <div style="height:1px;background:#F0F0F1;margin:16px 0"></div>
      <div style="font-size:9px;font-weight:700;color:#3D3D3D">About this meeting</div>
      <div style="font-size:9px;color:#6E6E72;line-height:1.6;margin-top:4px">30 de minute, pe Google Meet. Primești invitația pe email imediat după confirmare.</div>
      <div style="font-size:9px;color:#6E6E72;line-height:1.6;margin-top:6px">Ai nevoie de altă oră? Linkul de reprogramare e valabil până la începerea întâlnirii.</div></div>'''
    return f"""
<section class="page" id="p9">
  <div class="eyebrow">08 · Mobil</div>
  <h2>Aceleași componente, o singură coloană</h2>
  <p class="lede">Dino-Mail pe telefon e web (PWA), dar și Apple Mail nativ prin IMAP. Aici e
  varianta web: listă → reader, tab bar cu cele patru suprafețe, booking fără chrome.</p>
  <div class="rule"></div>
  <div style="display:flex;gap:6mm;justify-content:center">
    <div>{board(listm, w=390, h=844, scale=0.54, cls="tight")}<div class="tiny" style="text-align:center;margin-top:1.5mm">Mail · listă</div></div>
    <div>{board(readerm, w=390, h=844, scale=0.54, cls="tight")}<div class="tiny" style="text-align:center;margin-top:1.5mm">Mail · reader</div></div>
    <div>{board(bookm, w=390, h=844, scale=0.54, cls="tight")}<div class="tiny" style="text-align:center;margin-top:1.5mm">Booking</div></div>
  </div>
  <div style="margin-top:7mm" class="grid3">
    <div class="note"><b>Touch:</b> ținte minime 44px; rândurile urcă la 74px pe mobil.</div>
    <div class="note"><b>Tab bar:</b> 50px, 4 intrări, fără badge-uri în afara Mail.</div>
    <div class="note"><b>Reader:</b> toolbar lipit jos, nu sus — degetul mare ajunge.</div>
  </div>
  {foot(9)}
</section>"""

def decisions_page():
    rows = [
        ("Accent", "#141414 (near-black)", "albastru #0074E2", "butoanele primare și selecția"),
        ("Rază card", "16px", "12 / 20", "carduri, dialoguri, panouri"),
        ("Rază control", "8px", "6 / 10", "butoane, inputuri, chips"),
        ("Rând mail", "68px", "60 / 76", "densitatea inbox-ului"),
        ("Sidebar", "216px", "200 / 240", "navigarea principală"),
        ("Listă", "320px", "300 / 360", "coloana de mesaje"),
        ("Agent", "260px, mereu vizibil", "toggle / drawer", "panoul de asistent"),
        ("Font", "Figtree 14", "Inter / system", "tot UI-ul"),
        ("Umbră", "0 8 24 · 5%", "fără umbră, doar border", "carduri și dialoguri"),
        ("Dark mode", "da, din tokeni", "nu în v1", "aceleași componente"),
    ]
    trs = "".join(f'<tr><td>{a}</td><td class="v">{b}</td><td>{c}</td><td style="color:#6E6E72">{d}</td></tr>' for a, b, c, d in rows)
    return f"""
<section class="page" id="p10">
  <div class="eyebrow">09 · Decizii</div>
  <h2>Ce confirmăm înainte să scriem UI-ul</h2>
  <p class="lede">Fiecare rând e o valoare care se schimbă o dată, în tokeni, și se propagă în toate
  cele patru suprafețe. Spune doar valoarea dorită.</p>
  <div class="rule"></div>
  <table class="dec">
    <colgroup><col style="width:20%"><col style="width:26%"><col style="width:24%"><col style="width:30%"></colgroup>
    <thead><tr><th>Decision</th><th>Azi</th><th>Alternativă</th><th>Unde se vede</th></tr></thead>
    <tbody>{trs}</tbody>
  </table>
  <div class="grid2" style="margin-top:6mm">
    <div class="note"><b>Ordinea de lucru:</b> 1) confirmăm tokenii · 2) înghețăm layout-urile ·
    3) construim shell-ul (sidebar + topbar + listă) · 4) abia apoi ecranele.</div>
    <div style="border-left:2px solid #B45309;background:#FFFBF4;padding:2.6mm 3.2mm;font-size:7.2pt;line-height:1.5;color:#5A3A12">
    <b>Ce nu e în review:</b> iconografia (vine din Astryx), microcopy-ul, animațiile și dark mode-ul —
    le facem după ce layout-ul e stabil.</div>
  </div>
  <div style="font-size:6.6pt;letter-spacing:.12em;text-transform:uppercase;color:#8A8A8E;font-weight:700;margin-top:6mm">Cum îmi dai feedback</div>
  <div class="grid3" style="margin-top:2mm">
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
      <div class="mono" style="font-size:7pt">„pin 3: 68 → 60”</div>
      <div class="tiny" style="margin-top:1mm">Schimbă o singură valoare, în layout-ul de mail.</div></div>
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
      <div class="mono" style="font-size:7pt">„carduri r12, nu 16”</div>
      <div class="tiny" style="margin-top:1mm">Se aplică în token, peste tot.</div></div>
    <div class="card" style="border:1px solid #E7E7E9;border-radius:10px;padding:3mm">
      <div class="mono" style="font-size:7pt">„accent albastru”</div>
      <div class="tiny" style="margin-top:1mm">Schimbă doar rolul de accent, nu componentele.</div></div>
  </div>
  <div style="font-size:6.6pt;letter-spacing:.12em;text-transform:uppercase;color:#8A8A8E;font-weight:700;margin-top:6mm">Următorul pas</div>
  <div class="small">După feedback: actualizez tokenii, regenerez acest PDF cu valorile noi și pornesc
  shell-ul în <span class="mono">app/src/client</span> pe Astryx, cu cele patru rute deja legate.</div>
  {foot(10)}
</section>"""

JS = """
<script>
(function(){
  var out=[];
  document.querySelectorAll('.page').forEach(function(p,i){
    out.push({p:i+1,h:p.scrollHeight,c:p.clientHeight,over:Math.max(0,p.scrollHeight-p.clientHeight)});
  });
  var pre=document.createElement('pre'); pre.id='__audit'; pre.style.display='none';
  pre.textContent=JSON.stringify(out); document.body.appendChild(pre);
  var m=location.hash.match(/^#p(\\d+)$/);
  if(m){
    document.querySelectorAll('.page').forEach(function(p,i){ if(i+1!=+m[1]) p.style.display='none'; });
    document.documentElement.style.background='#fff';
    window.scrollTo(0,0); document.documentElement.scrollTop=0; document.body.scrollTop=0;
  }
})();
</script>
"""

HTML = f"""<!doctype html><html lang="ro"><head><meta charset="utf-8"/>
<title>Dino-Mail — design review 01</title>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700;800&display=swap" rel="stylesheet"/>
<style>{CSS}</style></head><body>
{page_cover()}
{page_tokens()}
{mail_page()}
{admin_page()}
{calendar_page()}
{booking_page()}
{components_a()}
{components_b()}
{mobile_page()}
{decisions_page()}
{JS}
</body></html>"""

with open(OUT_HTML, "w", encoding="utf-8") as fh:
    fh.write(HTML)

os.makedirs(PROFILE, exist_ok=True)
cmd = [CHROME, "--headless=new", "--disable-gpu", "--no-pdf-header-footer", "--no-sandbox",
       f"--user-data-dir={PROFILE}", "--run-all-compositor-stages-before-draw",
       "--virtual-time-budget=9000", f"--print-to-pdf={OUT_PDF}", f"file://{OUT_HTML}"]
res = subprocess.run(cmd, capture_output=True, text=True)
print("chrome exit", res.returncode)
if res.returncode != 0:
    print(res.stderr[-1200:])
print("pdf:", os.path.exists(OUT_PDF), os.path.getsize(OUT_PDF) if os.path.exists(OUT_PDF) else 0)
