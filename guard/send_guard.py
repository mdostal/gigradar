#!/usr/bin/env python3
"""Agent hook: stop agents from sending in Gmail and LinkedIn. People are not affected.

Runs as a PreToolUse and PostToolUse hook for Claude Code. Codex is not covered yet.
  Post: remembers which page each T3 preview tab shows.
  Pre:  refuses an action that would send a message, invite or email.
A tab whose page is unknown is refused for actions, with the fix in the message.

One exception: a message that Votum just released (docs/outreach-approval.md in the GigRadar repo). It allows one click
on Send in Gmail, after the guard itself saw that the compose box holds exactly that message. Without "votum.json"
in the state folder there is no exception.
  send_guard.py read   prints the read and the click that count.

It catches honest mistakes. An agent that sets out to get around it still can.
Switch: the file "mode" in the state folder holds "block" (default) or "off". Only the owner changes it.
"""
import fcntl, hashlib, http.client, json, os, re, socket, stat, sys, time
from contextlib import contextmanager
from datetime import datetime
from urllib.parse import quote, urlparse

STATE = os.environ.get("SEND_GUARD_STATE") or os.path.join(
    os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "gigradar", "send-guard")
ACTION_JS = re.compile(r"\.click\s*\(|dispatchEvent|requestSubmit|\.submit\s*\(|KeyboardEvent|\.call\s*\(", re.I)
SEND_WORD = re.compile(
    r"\bsend\b|sendnow|msg-form|msg-overlay|\baoO\b|T-I-atl|\bconnect\b|\binvit|\binmail\b|schedule send|\bNachricht senden\b", re.I)
NET_WRITE = re.compile(r"(fetch\s*\(|XMLHttpRequest|sendBeacon)[\s\S]*?(POST|PUT|\.send\s*\(|sendBeacon)", re.I)
MAIL_API = re.compile(r"gmail\.googleapis\.com[^\s'\"]*/(messages|drafts)/send|smtp\.gmail\.com|voyager/api/[^\s'\"]*(message|invitation)", re.I)
MCP_SEND = re.compile(r"(gmail|email|linkedin|heyreach).*send|send.*(gmail|email|mail_message|linkedin)|gigradar__approve_scheduling_reply", re.I)
TELL = ("Blocked by the owner's send rule: agents do not send in Gmail or LinkedIn. "
        "Leave the text as a draft and show it to the owner, who presses Send. Do not look for another way to send it. ")


def surface(url):
    """'mail', 'linkedin' (people and messages), 'jobs' or None."""
    u = urlparse(url or "")
    host = (u.hostname or "").lower()
    if host == "mail.google.com":
        return "mail"
    if host == "linkedin.com" or host.endswith(".linkedin.com"):
        return "jobs" if u.path.startswith("/jobs/") else "linkedin"
    return None


def tabs_path():
    return os.path.join(STATE, "tabs.json")


def load_tabs():
    try:
        with open(tabs_path()) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def find_urls(o, tab, out):
    """Collect tabId -> url from any preview tool result."""
    if isinstance(o, str):
        s = o.strip()
        if s[:1] in "{[":
            try:
                find_urls(json.loads(s), tab, out)
            except ValueError:
                pass
        return
    if isinstance(o, list):
        for x in o:
            find_urls(x, tab, out)
        return
    if isinstance(o, dict):
        if isinstance(o.get("tabId"), str) and isinstance(o.get("url"), str):
            out[o["tabId"]] = o["url"]
        if tab and isinstance(o.get("pageUrl"), str):
            out[tab] = o["pageUrl"]
        for v in o.values():
            if isinstance(v, (dict, list, str)):
                find_urls(v, tab, out)


def remember(ev):
    tab = (ev.get("tool_input") or {}).get("tabId")
    seen = {}
    find_urls(ev.get("tool_response"), tab, seen)
    if tab and "preview_navigate" in ev.get("tool_name", "") and tab not in seen:
        seen[tab] = (ev.get("tool_input") or {}).get("url", "")
    if not seen:
        return
    os.makedirs(STATE, exist_ok=True)
    tabs = load_tabs()
    now = int(time.time())
    for t, u in seen.items():
        # Only the address is kept, without the query: searches can hold private text.
        p = urlparse(u)
        tabs[t] = {"url": f"{p.scheme}://{p.netloc}{p.path}", "at": now}
    tabs = {t: v for t, v in tabs.items() if now - v.get("at", 0) < 14 * 86400}
    tmp = f"{tabs_path()}.{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(tabs, f)
    os.replace(tmp, tabs_path())


def decide(ev, tabs):
    """Return a reason to refuse, or None."""
    name = ev.get("tool_name", "")
    inp = ev.get("tool_input") or {}
    if name in ("Bash", "shell", "exec_command", "local_shell"):
        return TELL if MAIL_API.search(json.dumps(inp)) else None
    if MCP_SEND.search(name):
        return TELL
    if name.endswith("preview_evaluate") or name.endswith("preview_act"):
        tab = inp.get("tabId")
        url = (tabs.get(tab) or {}).get("url") if tab else None
        js = inp.get("expression", "") if name.endswith("preview_evaluate") else None
        act = inp.get("action")
        if js is not None:
            if MAIL_API.search(js):
                return TELL
            if not ACTION_JS.search(js) and not NET_WRITE.search(js):
                return None
        elif act in ("hover", "scroll", "upload"):
            return None
        if not url:
            return ("The send rule needs to know which page this tab shows. "
                    "Call preview_status, pass tabId, then try again.")
        where = surface(url)
        if where is None:
            return None
        if where == "jobs":
            # Easy Apply keeps working. The message box can float over a jobs page.
            text = js if js is not None else str(inp.get("locator", "")) + str(inp.get("selector", ""))
            return TELL if re.search(r"msg-form|msg-overlay|\bconnect\b", text, re.I) else None
        if js is not None:
            if NET_WRITE.search(js) or SEND_WORD.search(js):
                return TELL
            if where == "linkedin" and "/messaging" in url:
                return TELL + "To open a conversation, navigate to its address instead of clicking."
            return None
        if act == "press":
            ok = inp.get("key") in ("Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Backspace", "Delete")
            return None if ok else TELL
        if act == "type":
            return TELL + "Typing a line break can send here." if where == "linkedin" and "\n" in inp.get("text", "") else None
        if act == "select":
            return None
        target = f"{inp.get('locator', '')} {inp.get('selector', '')}".strip()
        if SEND_WORD.search(target):
            return TELL
        if not target or "aria-ref" in target:
            return (TELL + "This click does not say what it presses. Use a role or text locator that names "
                    "the control, or open the message by its address.")
        return None
    return None


# --- The one exception: a message that Votum released ---

GMAIL = "mail.google.com"
RELEASE_SECONDS = 120
LOCK_SECONDS = 2
KEEP_SECONDS = 14 * 86400
# Exactly one Send button on the page, and this click is the only one that can pass.
GMAIL_SEND = 'div[role="button"][data-tooltip^="Send "]'
GMAIL_READ = """(() => {
  const all = (root, css) => [...root.querySelectorAll(css)];
  const out = {gigradarCompose: 1, site: location.hostname, top: window.top === window};
  const sends = all(document, 'div[role="button"][data-tooltip^="Send "]');
  const boxes = all(document, '[contenteditable="true"]');
  out.sends = sends.length; out.boxes = boxes.length;
  if (sends.length !== 1 || boxes.length !== 1) return out;
  const box = boxes[0];
  let root = sends[0];
  while (root && !(root.contains(box) && root.querySelector('input[name="subjectbox"]'))) root = root.parentElement;
  if (!root || root === document.body) return out;
  const people = (css) => [...new Set(all(root, css).flatMap((e) => [e, ...all(e, '[email],[data-hovercard-id]')])
    .filter((e) => !box.contains(e)).flatMap((e) => [e.getAttribute('email'), e.getAttribute('data-hovercard-id')])
    .filter((a) => a && a.includes('@')).map((a) => a.toLowerCase()))].sort();
  out.to = people('[name="to"]'); out.cc = people('[name="cc"]'); out.bcc = people('[name="bcc"]');
  out.everyone = people('*');
  out.typed = all(root, 'input,textarea').filter((e) => e.type !== 'hidden' && e.name !== 'subjectbox' && e.value.includes('@')).length;
  out.subject = root.querySelector('input[name="subjectbox"]').value;
  // innerText doubles Gmail's empty lines, so the lines are put together here.
  const nl = String.fromCharCode(10);
  let text = '';
  const walk = (node) => {
    if (node.nodeType === 3) { text += node.data.split(nl).join(' '); return; }
    if (node.nodeName === 'BR') { text += nl; return; }
    const block = node !== box && ['DIV', 'P'].includes(node.nodeName);
    if (block && text && !text.endsWith(nl)) text += nl;
    node.childNodes.forEach(walk);
    if (block && !text.endsWith(nl)) text += nl;
  };
  walk(box);
  out.body = text;
  const plainLink = (e) => ['', 'https://', 'http://', 'mailto:'].some((start) =>
    [e.getAttribute('href'), e.getAttribute('href').replace(/[/]$/, '')].includes(start + e.textContent.trim()));
  out.media = all(box, '*').filter((e) => e.matches('a[href]') ? !plainLink(e) : !['DIV', 'P', 'BR', 'SPAN', 'FONT', 'WBR'].includes(e.nodeName)).length;
  const visible = (text) => [...text].filter((c) => c.trim()).join('');
  out.hidden = visible(box.textContent) !== visible(box.innerText);
  out.files = all(root, 'input[name="attach"],[aria-label^="Attachment"],[download_url]').length;
  out.account = all(document, 'a[href*="accounts.google.com/SignOutOptions"]').map((e) => e.getAttribute('aria-label') || '').join(' ').toLowerCase();
  out.dialog = !!root.closest('[role="dialog"]') || !!root.querySelector('[role="dialog"]');
  out.threads = [...new Set(all(document, '[data-legacy-thread-id]').map((e) => e.getAttribute('data-legacy-thread-id')))];
  return out;
})()"""


class NotReleased(Exception):
    """Why a release does not count. Never holds text of the message."""


@contextmanager
def releases():
    """The releases by session, and every ballot that ever counted. Written back when the block ends well."""
    os.makedirs(STATE, exist_ok=True)
    path = os.path.join(STATE, "releases.json")
    with open(os.path.join(STATE, "releases.lock"), "w") as lock:
        # Claude Code stops waiting for a hook after 10 s and then lets the tool run, so never wait long.
        give_up = time.monotonic() + LOCK_SECONDS
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= give_up:
                    raise TimeoutError("another guard holds the lock")
                time.sleep(0.05)
        try:
            with open(path) as f:
                before = f.read()
            data = json.loads(before)
        except FileNotFoundError:
            before, data = None, {"active": {}, "used": {}}
        yield data
        now = time.time()
        data["active"] = {k: v for k, v in data["active"].items() if now - v["at"] <= RELEASE_SECONDS}
        data["used"] = {k: v for k, v in data["used"].items() if now - v < KEEP_SECONDS}
        after = json.dumps(data)
        if after != before:
            tmp = f"{path}.{os.getpid()}"
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                f.write(after)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)


def find_object(o, key):
    """The outermost object with this key in a tool result. Text inside it is never searched."""
    if isinstance(o, str):
        try:
            o = json.loads(o) if o.strip()[:1] in "{[" and o.strip() else None
        except ValueError:
            return None
    if isinstance(o, dict):
        if key in o:
            return o
        o = list(o.values())
    if isinstance(o, list):
        for x in o:
            found = find_object(x, key)
            if found is not None:
                return found
    return None


def refuse_shared(start):
    at, first = start, True
    while True:
        s = os.stat(at)
        sticky = not first and s.st_mode & stat.S_ISVTX
        if s.st_uid not in (os.getuid(), 0) or (s.st_mode & 0o022 and not sticky):
            raise NotReleased("another user could change the folder of Votum's socket")
        if at == os.path.dirname(at):
            return
        at, first = os.path.dirname(at), False


def ask_votum(cfg, path):
    """One read over Votum's socket, in a folder that only this user can open."""
    folder = os.path.dirname(cfg["socket"])
    try:
        d, s = os.lstat(folder), os.lstat(cfg["socket"])
        if not stat.S_ISDIR(d.st_mode) or d.st_uid != os.getuid() or d.st_mode & 0o077:
            raise NotReleased("the folder of Votum's socket isn't private")
        if not stat.S_ISSOCK(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o022:
            raise NotReleased("Votum's socket isn't private")
        refuse_shared(os.path.realpath(folder))
        refuse_shared(os.path.realpath(os.path.dirname(folder)))
        with open(cfg["tokenFile"]) as f:
            if os.fstat(f.fileno()).st_mode & 0o077:
                raise NotReleased("others can read the guard's Votum token")
            token = f.read().strip()
        conn = http.client.HTTPConnection("localhost", timeout=4)
        conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.sock.settimeout(4)
        conn.sock.connect(cfg["socket"])
        conn.request("GET", path, headers={"Authorization": f"Bearer {token}"})
        res = conn.getresponse()
        body = res.read(4_000_000)
        conn.close()
        if res.status != 200:
            raise NotReleased(f"Votum answered {res.status}")
        return json.loads(body)
    except (OSError, ValueError, http.client.HTTPException) as e:
        raise NotReleased(f"Votum can't be asked ({type(e).__name__})")


def canonical_hash(value):
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def when(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def accept(ev, now):
    """Take a release from release_outreach's result, but only if Votum says the same about it."""
    r = (find_object(ev.get("tool_response"), "release") or {}).get("release")
    if not isinstance(r, dict):
        return None  # Not released. The tool says why.
    tab, message = r.get("tabId"), r.get("message")
    if r.get("site") != GMAIL:
        raise NotReleased("agents can't press Send on this site. The owner does")
    try:
        with open(os.path.join(STATE, "votum.json")) as f:
            cfg = json.load(f)
    except OSError:
        raise NotReleased("the owner has not set the guard up for releases")
    if GMAIL not in cfg.get("sites", []):
        raise NotReleased("the owner has not allowed releases on this site")
    if not isinstance(tab, str) or not tab or tab != (ev.get("tool_input") or {}).get("tabId"):
        raise NotReleased("the release names no tab")
    if message.get("attachments"):
        raise NotReleased("the guard can't check attachments")
    used_at = when(r["usedAt"])
    if not now - RELEASE_SECONDS <= used_at <= now + 5:
        raise NotReleased("the release is too old")

    ballot = r["ballotId"]
    b = ask_votum(cfg, f"/v1/ballots/{quote(ballot, safe='')}?subjectHash={quote(r['subjectHash'], safe='')}")
    subject = b.get("subject") or {}
    # Votum has no released text in a result, but its hash is the subject's revision.
    if not (b.get("ballotId") == ballot and b.get("subjectHash") == r["subjectHash"] and b.get("mode") == "live"
            and b.get("state") == "decided" and subject.get("action") == "message.send"
            and subject.get("revision") == canonical_hash({"message": message, "threadId": r.get("threadId")})
            and any(x.get("code") == "already-used" for x in b.get("reasons", []))
            and now - when(b["closedAt"]) < 86400):
        raise NotReleased("Votum did not release this message")
    return {"tab": tab, "ballot": ballot, "at": min(used_at, now), "threadId": r.get("threadId"), "message": message, "seen": False, "reading": None, "running": {}}


def lines(text):
    text = text.replace("\r\n", "\n").replace("\u00a0", " ")
    return "\n".join(line.rstrip() for line in text.split("\n")).strip("\n")


def mismatch(page, release):
    """What in the compose box is not the released message, or None."""
    m = release["message"]
    low = lambda people: sorted({p.lower() for p in people})
    to, cc, account = low(m["to"]), low(m.get("cc", [])), m["account"].lower()
    if page.get("site") != GMAIL or page.get("top") is not True:
        return "page"
    if page.get("sends") != 1 or page.get("boxes") != 1 or "body" not in page:
        return "compose box: there must be exactly one open"
    if account not in re.split(r"[\s()<>,:]+", page["account"]):
        return "account"
    if page["to"] != to or page["cc"] != cc or page["bcc"] or page["typed"] or set(page["everyone"]) - set(to) - set(cc) - {account}:
        return "recipients"
    if page["subject"] != m.get("subject", ""):
        return "subject"
    if lines(page["body"]) != lines(m["body"]) or page["media"] or page["hidden"] or page["files"]:
        return "text"
    if release["threadId"] is None:
        return None if page["dialog"] else "conversation: a new message needs its own compose window"
    return None if not page["dialog"] and page["threads"] == [release["threadId"]] else "conversation"


def is_read(ev):
    inp = ev.get("tool_input") or {}
    return ev.get("tool_name", "").endswith("preview_evaluate") and inp.get("expression", "").strip() == GMAIL_READ


def is_send_click(ev):
    inp = {k: v for k, v in (ev.get("tool_input") or {}).items() if k != "tabId"}
    return ev.get("tool_name", "").endswith("preview_act") and inp == {"action": "click", "selector": GMAIL_SEND}


def after_tool(ev):
    """Post: note a release, or what a read of the compose box showed. Returns something to tell the agent, or None."""
    name, session, now = ev.get("tool_name", ""), ev.get("session_id"), time.time()
    if not session:
        return None
    if name.startswith("mcp__") and name.endswith("gigradar__release_outreach"):
        try:
            release = accept(ev, now)
        except NotReleased as e:
            return f"The guard keeps Send blocked: {e}. Leave the message for the owner to send."
        except Exception as e:
            return f"The guard keeps Send blocked: it could not read this release ({type(e).__name__})."
        if release:
            with releases() as data:
                if release["ballot"] in data["used"]:
                    return "The guard keeps Send blocked: this release was used before."
                data["used"][release["ballot"]] = now
                data["active"][session] = release
        return None
    if "preview_" in name and os.path.exists(os.path.join(STATE, "releases.json")):
        with releases() as data:
            for release in data["active"].values():
                release["running"].pop(ev.get("tool_use_id"), None)
    if is_read(ev):
        page = find_object(ev.get("tool_response"), "gigradarCompose")
        with releases() as data:
            release = data["active"].get(session)
            if not release or release["tab"] != ev["tool_input"].get("tabId"):
                return None
            alone = release["reading"] == ev.get("tool_use_id") and not any(now - at < 60 for at in release["running"].values())
            wrong = mismatch(page, release) if page else "page: the read gave no result"
            wrong = wrong or (None if alone else "timing: something else ran at the same time. Read again")
            release["seen"] = wrong is None
            if wrong:
                return f"The guard keeps Send blocked. Not as released: {wrong}."
    return None


def before_tool(ev, tabs):
    """Pre: is this the one click that a release allows? Any other action in between makes the last read worthless."""
    session, now = ev.get("session_id"), time.time()
    if not os.path.exists(os.path.join(STATE, "releases.json")):
        return False
    tab, call = (ev.get("tool_input") or {}).get("tabId"), ev.get("tool_use_id")
    in_browser = "preview_" in ev.get("tool_name", "")
    with releases() as data:
        release = data["active"].get(session)
        seen = bool(release and release["seen"])
        for owner, r in data["active"].items():
            if owner == session or (in_browser and tab in (None, r["tab"])):
                mine = owner == session and is_read(ev)
                r["seen"], r["reading"] = False, call if mine and call else None
                if in_browser and not mine:
                    r["running"][call or "?"] = now
        if not release:
            return False
        if not is_send_click(ev):
            return False
        # The first attempt uses it up, whatever comes of it.
        del data["active"][session]
        return (seen and tab == release["tab"] and now - release["at"] <= RELEASE_SECONDS
                and urlparse((tabs.get(tab) or {}).get("url", "")).hostname == GMAIL)


def drop_release(ev):
    """A refused attempt to send uses the release up too."""
    if os.path.exists(os.path.join(STATE, "releases.json")):
        with releases() as data:
            data["active"].pop(ev.get("session_id"), None)


def main():
    if sys.argv[1:] == ["read"]:
        print(json.dumps({"expression": GMAIL_READ, "click": {"action": "click", "selector": GMAIL_SEND}}, indent=2))
        return 0
    try:
        ev = json.load(sys.stdin)
        post = ev.get("hook_event_name") == "PostToolUse"
        if post:
            if not is_read(ev):  # That one holds text of the message.
                remember(ev)
            tell = after_tool(ev)
            if tell:
                print(tell, file=sys.stderr)
                return 2
            return 0
        try:
            with open(os.path.join(STATE, "mode")) as f:
                if f.read().strip() == "off":
                    return 0
        except OSError:
            pass
        tabs = load_tabs()
        if before_tool(ev, tabs):
            return 0
        why = decide(ev, tabs)
        if why:
            drop_release(ev)
    except Exception as e:  # a broken guard must not let a send through
        why = f"The send guard failed ({type(e).__name__}), so this was refused."
        if 'post' in locals() and post:
            return 0
    if why:
        try:
            with open(os.path.join(STATE, "blocked.log"), "a") as f:
                f.write(json.dumps({"at": int(time.time()), "tool": ev.get("tool_name"), "session": ev.get("session_id")}) + "\n")
        except Exception:
            pass
        print(why, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
